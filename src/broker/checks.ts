// run_trusted_checks: run the owner's verification manifest once and report outcomes. Advisory only: the
// runner's own gate still decides a review after the session. Docs: docs/plans/mcp-capability-broker.md, 3.3.

import { CANCELLED, type CheckResult, runCheck } from '../verification/executor.ts';
import { untrustedRoots } from '../verification/gate.ts';
import { loadTrusted, type Manifest, ManifestError } from '../verification/manifest.ts';
import { type Context, Refusal } from './git.ts';

const OUTPUT_TAIL_CHARS = 1024;

export async function runTrustedChecks(context: Context, timeoutSeconds: number, callDir: string,
  root: string): Promise<Record<string, unknown>> {
  if (context.manifest === null || context.manifestDigest === null) {
    throw new Refusal('MANIFEST_UNAVAILABLE', 'The runner started no verification manifest for this run.');
  }
  let manifest: Manifest;
  try {
    manifest = loadTrusted(context.manifest, untrustedRoots(context.workspace, context.writeDirs));
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    throw new Refusal('MANIFEST_UNAVAILABLE', error.message);
  }
  if (manifest.digest !== context.manifestDigest) {
    throw new Refusal('MANIFEST_CHANGED', 'The verification manifest changed since the run started.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  const results: CheckResult[] = [];
  try {
    for (const [index, check] of manifest.checks.entries()) {
      const result = await runCheck(check, root, callDir, index, { signal: controller.signal });
      results.push(result);
      if (result.outcome === CANCELLED) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return {
    manifest_digest: manifest.digest,
    advisory: 'The runner runs its own checks when review is requested; this result is not review evidence.',
    overall_timeout: controller.signal.aborted,
    checks: results.map((result) => ({
      id: result.id, outcome: result.outcome, exit_code: result.exit_code, passed: result.outcome === 'passed',
      seconds: result.duration_seconds, output_tail: result.diagnostics.slice(-OUTPUT_TAIL_CHARS),
    })),
  };
}
