// Save check evidence and decide later whether it still proves a pass.
// The digest detects corruption and interrupted writes; it is not a signature.
// Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V004-evidence.md.

import { readFileSync } from 'node:fs';
import { canonical, sha256, sortKeys } from '../common/digest.ts';
import { atomicWrite, now } from '../common/files.ts';
import { PASSED, type CheckResult } from './executor.ts';
import { type Fingerprint, fingerprintRecord } from './fingerprint.ts';
import type { Check, Manifest } from './manifest.ts';

export const SCHEMA = 'agent-handoff/verification-evidence';
export const VERSION = 1;
export const FILE_NAME = 'evidence.json';
export const RESULT_PASSED = 'passed';
export const RESULT_FAILED = 'failed';
export const RESULT_CANCELLED = 'cancelled';
const FIELDS = ['schema', 'version', 'run_id', 'task', 'created_utc', 'manifest', 'exclude', 'fingerprint_before',
  'fingerprint_after', 'changed_during_checks', 'checks', 'result', 'reason', 'record_digest'].sort();
const SUMMARY_CHECK_FIELDS = ['id', 'outcome', 'exit_code', 'duration_seconds'] as const;
const ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|\\\\|(?<![\w.])\/)[^\s'"]*/g;

/** The evidence record is missing, corrupt or not the version this runtime writes. */
export class EvidenceError extends Error {}

type FingerprintSummary = { repository?: string; head?: string; digest?: string };
export interface EvidenceRecord {
  schema: string;
  version: number;
  run_id: string;
  task: string;
  created_utc: string;
  manifest: { path: string | null; digest: string | null };
  exclude: string[];
  fingerprint_before: FingerprintSummary | null;
  fingerprint_after: FingerprintSummary | null;
  changed_during_checks: string[];
  checks: Partial<CheckResult>[];
  result: string;
  reason: string | null;
  record_digest?: string;
}

function recordDigest(record: EvidenceRecord): string {
  const content: Record<string, unknown> = { ...record };
  delete content['record_digest'];
  return sha256(canonical(content));
}

const sameArgv = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/** Recompute the verdict from the recorded outcomes. Returns [passed, reason]. */
export function passes(record: EvidenceRecord, manifestChecks: Check[]): [boolean, string | null] {
  const checks = record.checks;
  if (!Array.isArray(checks)) return [false, 'evidence has no check list'];
  const recorded = checks.map((check) => (check && typeof check === 'object' ? check.id : undefined));
  if (recorded.length !== manifestChecks.length || recorded.some((id, i) => id !== manifestChecks[i]!.id)) {
    return [false, 'evidence checks do not match the manifest'];
  }
  for (const [i, rule] of manifestChecks.entries()) {
    const check = checks[i]!;
    if (check.outcome !== PASSED || check.exit_code !== rule.expectExitCode || !sameArgv(check.argv, rule.argv) ||
      check.cwd !== rule.cwd) {
      return [false, 'check ' + rule.id + ' ' + String(check.outcome)];
    }
  }
  const before = record.fingerprint_before;
  const after = record.fingerprint_after;
  if (!before || !after || !before.digest) return [false, 'evidence has no workspace fingerprint'];
  if (before.digest !== after.digest || record.changed_during_checks?.length) {
    return [false, 'workspace changed during checks'];
  }
  return [true, null];
}

export function buildRecord(runId: string, task: string, manifest: Manifest, exclude: readonly string[],
  before: Fingerprint | null, after: Fingerprint | null, changed: string[], results: CheckResult[],
  reason: string | null = null): EvidenceRecord {
  const record: EvidenceRecord = {
    schema: SCHEMA, version: VERSION, run_id: runId, task, created_utc: now(),
    manifest: { path: manifest.path, digest: manifest.digest }, exclude: [...exclude],
    fingerprint_before: before ? fingerprintRecord(before) : null,
    fingerprint_after: after ? fingerprintRecord(after) : null,
    changed_during_checks: [...changed], checks: results.map((result) => ({ ...result })),
    result: RESULT_FAILED, reason,
  };
  const [passed, failure] = passes(record, manifest.checks);
  if (reason === null && !passed) record.reason = failure;
  record.result = passed && reason === null ? RESULT_PASSED : RESULT_FAILED;
  return record;
}

export function writeRecord(path: string, record: EvidenceRecord): EvidenceRecord {
  const stored = { ...record, record_digest: recordDigest(record) };
  atomicWrite(path, JSON.stringify(sortKeys(stored), null, 2) + '\n');
  return stored;
}

export function loadRecord(path: string): EvidenceRecord {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new EvidenceError('Verification evidence is missing.');
    throw new EvidenceError('Verification evidence could not be read.');
  }
  let record: EvidenceRecord;
  try {
    record = JSON.parse(text);
  } catch {
    throw new EvidenceError('Verification evidence is corrupt.');
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record) || record.schema !== SCHEMA) {
    throw new EvidenceError('Verification evidence has an unknown format.');
  }
  if (record.version !== VERSION) throw new EvidenceError('Unsupported verification evidence version.');
  const keys = Object.keys(record).sort();
  if (keys.length !== FIELDS.length || keys.some((key, i) => key !== FIELDS[i])) {
    throw new EvidenceError('Verification evidence has missing or unknown fields.');
  }
  if (record.record_digest !== recordDigest(record)) {
    throw new EvidenceError('Verification evidence is corrupt or was modified.');
  }
  return record;
}

/** null if `record` is a pass for this manifest and the current fingerprint, else the reason. */
export function validateRecord(record: EvidenceRecord, manifest: Manifest, current: Fingerprint,
  task: string | null = null): string | null {
  if (task !== null && record.task !== task) return 'evidence belongs to another task';
  if (record.manifest?.digest !== manifest.digest) return 'evidence was produced with a different manifest';
  if (record.result !== RESULT_PASSED) return 'checks did not pass: ' + String(record.reason);
  const [passed, reason] = passes(record, manifest.checks);
  if (!passed) return reason;
  const after = record.fingerprint_after!;
  if (after.repository !== current.repository) return 'evidence belongs to another repository';
  if (after.digest !== current.digest) return 'workspace changed after checks';
  return null;
}

/** Shareable summary: ids, outcomes and digests only; no output, argv or absolute paths. */
export function summary(record: Partial<EvidenceRecord>, privateRoots: string[] = []) {
  let reason = record.reason ?? null;
  if (reason) {
    for (const root of privateRoots) reason = reason.split(root).join('<private>');
    reason = reason.replace(ABSOLUTE_PATH, '<private>');
  }
  const after = record.fingerprint_after ?? record.fingerprint_before ?? {};
  return {
    result: record.result, reason, run_id: record.run_id, manifest_digest: record.manifest?.digest,
    fingerprint: after.digest, head: after.head, changed_during_checks: (record.changed_during_checks ?? []).slice(0, 20),
    checks: (record.checks ?? []).map((check) => Object.fromEntries(SUMMARY_CHECK_FIELDS.map((key) => [key, check[key]]))),
  };
}
