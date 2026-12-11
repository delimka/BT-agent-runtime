// Handle one review request: run the trusted checks, save evidence and re-check it against the code.
// Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V005-runner-gate.md.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { now } from '../common/files.ts';
import { inside } from '../common/paths.ts';
import { CANCELLED, type CheckResult, runCheck } from './executor.ts';
import { computeFingerprint, differences, escapeGlob, type Fingerprint, repositoryRoot } from './fingerprint.ts';
import { loadTrusted, type Manifest, ManifestError } from './manifest.ts';
import * as report from './report.ts';

export const EVIDENCE_DIRECTORY = 'verification';

/** The manifest's declared generated paths, plus the task file when it lies inside the checked root. */
export function exclusions(manifest: Manifest, root: string, taskFile: string | null = null): string[] {
  const extra = new Set<string>();
  if (taskFile !== null) {
    const top = realpathSync.native(resolve(root));
    const task = realpathSync.native(resolve(taskFile));
    // The runner rewrites the task's status; a task in another repository is not an input here.
    if (inside(task, top)) extra.add(escapeGlob(relative(top, task).split('\\').join('/')));
  }
  return [...new Set([...manifest.exclude, ...extra])].sort();
}

/** Every location an agent may edit, with the Git repositories around them. */
export function untrustedRoots(workspace: string, writeDirs: string[]): string[] {
  const roots = [workspace, ...writeDirs];
  for (const root of [...roots]) {
    try {
      roots.push(repositoryRoot(root));
    } catch {
      // A non-Git root fails later, if it is fingerprinted.
    }
  }
  return roots;
}

export interface VerifyOptions {
  log?: (message: string) => void;
  taskFile?: string | null;
  signal?: AbortSignal;
}

/** Run every check once in `root` and return a written, re-validated evidence record. Never throws for an
 * ordinary failure; an aborted signal yields a `cancelled` record. */
export async function verify(root: string, task: string, manifestPath: string, roots: string[], expectedDigest: string,
  runDir: string, options: VerifyOptions = {}): Promise<report.EvidenceRecord> {
  const log = options.log ?? console.log;
  const directory = join(runDir, EVIDENCE_DIRECTORY);
  const file = join(directory, report.FILE_NAME);
  const runId = runDir.split(/[\\/]/).pop()!;
  let manifest: Manifest;
  try {
    manifest = loadTrusted(manifestPath, roots);
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    return unverifiable(file, runId, task, null, 'manifest unavailable: ' + error.message);
  }
  if (manifest.digest !== expectedDigest) return unverifiable(file, runId, task, manifest, 'manifest changed during the run');
  const exclude = exclusions(manifest, root, options.taskFile ?? null);
  const results: CheckResult[] = [];
  let before: Fingerprint | null = null;
  let after: Fingerprint | null = null;
  let changed: string[] = [];
  let reason: string | null = null;
  try {
    before = computeFingerprint(root, manifest.digest, exclude);
    for (const [index, check] of manifest.checks.entries()) {
      log('verification: ' + check.id + ' started');
      const result = await runCheck(check, root, directory, index, { signal: options.signal });
      results.push(result);
      log('verification: ' + check.id + ' ' + result.outcome);
      if (result.outcome === CANCELLED) {
        reason = 'cancelled during ' + check.id;
        break;
      }
    }
    after = computeFingerprint(root, manifest.digest, exclude);
    changed = differences(before, after);
  } catch (error) {
    reason = 'verification error: ' + (error as Error).message;
  }
  const record = report.writeRecord(file, report.buildRecord(runId, task, manifest, exclude, before, after, changed,
    results, reason));
  if (reason?.startsWith('cancelled')) return { ...record, result: report.RESULT_CANCELLED }; // Stored as a failure.
  if (record.result !== report.RESULT_PASSED) return record;
  let current: Fingerprint | null = null;
  try {
    current = computeFingerprint(root, manifest.digest, exclude);
  } catch (error) {
    return report.writeRecord(file, { ...record, result: report.RESULT_FAILED, reason: (error as Error).message });
  }
  return confirm(file, record, manifest, task, current);
}

/** Read back a stored pass and check it against `current`; a failure is written to the file, not only returned. */
export function confirm(file: string, record: report.EvidenceRecord, manifest: Manifest, task: string,
  current: Fingerprint): report.EvidenceRecord {
  let problem: string | null;
  try {
    problem = report.validateRecord(report.loadRecord(file), manifest, current, task);
  } catch (error) {
    problem = (error as Error).message;
  }
  return problem ? report.writeRecord(file, { ...record, result: report.RESULT_FAILED, reason: problem }) : record;
}

function unverifiable(file: string, runId: string, task: string, manifest: Manifest | null,
  reason: string): report.EvidenceRecord {
  return report.writeRecord(file, {
    schema: report.SCHEMA, version: report.VERSION, run_id: runId, task, created_utc: now(),
    manifest: { path: manifest?.path ?? null, digest: manifest?.digest ?? null }, exclude: [],
    fingerprint_before: null, fingerprint_after: null, changed_during_checks: [], checks: [],
    result: report.RESULT_FAILED, reason,
  });
}

/** Newest evidence file recorded for `task`; unreadable files cannot be attributed and are skipped. */
export function latestEvidence(runsDirectory: string, task: string): string | null {
  let newest: [bigint, string] | null = null;
  let runs: string[];
  try {
    runs = readdirSync(runsDirectory);
  } catch {
    return null;
  }
  for (const run of runs) {
    const path = join(runsDirectory, run, EVIDENCE_DIRECTORY, report.FILE_NAME);
    try {
      if (JSON.parse(readFileSync(path, 'utf8'))?.task !== task) continue;
      const modified = statSync(path, { bigint: true }).mtimeNs;
      if (newest === null || modified > newest[0]) newest = [modified, path];
    } catch {
      continue;
    }
  }
  return newest?.[1] ?? null;
}

/** Validate stored evidence against the trusted manifest and the current code. */
export function checkEvidence(root: string, task: string, manifest: Manifest, evidencePath: string,
  taskFile: string | null = null): [report.EvidenceRecord | null, string | null] {
  let record: report.EvidenceRecord;
  let current: Fingerprint;
  try {
    record = report.loadRecord(evidencePath);
    current = computeFingerprint(root, manifest.digest, exclusions(manifest, root, taskFile));
  } catch (error) {
    return [null, (error as Error).message];
  }
  return [record, report.validateRecord(record, manifest, current, task)];
}
