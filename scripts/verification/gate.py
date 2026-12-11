"""Handle one review request: run the trusted checks, save evidence and re-check it against the code.

Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V005-runner-gate.md.
"""

import json
import subprocess

from runtime_common.files import now

from . import fingerprint, report
from .executor import CANCELLED, run_check
from .manifest import ManifestError, load_trusted

EVIDENCE_DIRECTORY = 'verification'


def exclusions(manifest, task):
    """The manifest's declared generated paths plus the task file, whose status the runner rewrites."""
    return tuple(sorted(set(manifest.exclude) | {task}))


def untrusted_roots(workspace, write_dirs):
    """Every location an agent may edit; a trusted manifest must be outside all of them."""
    roots = [workspace] + list(write_dirs)
    try:
        roots.append(fingerprint.repository_root(workspace))
    except fingerprint.FingerprintError:
        pass  # A non-Git workspace fails later, when it is fingerprinted.
    return roots


def verify(workspace, task, manifest_path, roots, expected_digest, run_dir, log=print):
    """Run every check once and return a written, re-validated evidence record.

    `task` is the workspace-relative POSIX task path. A KeyboardInterrupt during a check stops it and
    yields a `cancelled` record. Ordinary errors produce a failed record instead of raising.
    """
    directory = run_dir / EVIDENCE_DIRECTORY
    try:
        manifest = load_trusted(manifest_path, roots)
    except ManifestError as error:
        return _unverifiable(directory, run_dir.name, task, None, 'manifest unavailable: ' + str(error))
    if manifest.digest != expected_digest:
        return _unverifiable(directory, run_dir.name, task, manifest, 'manifest changed during the run')
    exclude = exclusions(manifest, task)
    results, before, after, changed, reason = [], None, None, [], None
    try:
        before = fingerprint.compute(workspace, manifest.digest, exclude)
        for index, check in enumerate(manifest.checks):
            log('verification: ' + check.id + ' started')
            result = run_check(check, workspace, directory, index)
            results.append(result)
            log('verification: ' + check.id + ' ' + result.outcome)
            if result.outcome == CANCELLED:
                reason = 'cancelled during ' + check.id
                break
        after = fingerprint.compute(workspace, manifest.digest, exclude)
        changed = fingerprint.differences(before, after)
    except KeyboardInterrupt:
        reason = 'cancelled'
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        reason = 'verification error: ' + str(error)
    record = report.write(directory / report.FILE_NAME,
                          report.build(run_dir.name, task, manifest, exclude, before, after, changed, results, reason))
    if reason and reason.startswith('cancelled'):
        record['result'] = report.RESULT_CANCELLED  # In memory only; the stored record stays a failure.
        return record
    if record['result'] != report.RESULT_PASSED:
        return record
    # Read back what was stored and check it against the workspace as it is now.
    try:
        stored = report.load(directory / report.FILE_NAME)
        current = fingerprint.compute(workspace, manifest.digest, exclude)
        problem = report.validate(stored, manifest, current, task)
    except (ValueError, OSError) as error:
        problem = str(error)
    if problem:
        record = dict(record, result=report.RESULT_FAILED, reason=problem)
    return record


def _unverifiable(directory, run_id, task, manifest, reason):
    record = {'schema': report.SCHEMA, 'version': report.VERSION, 'run_id': run_id, 'task': task,
              'created_utc': now(), 'manifest': {'path': str(manifest.path) if manifest else None,
                                                        'digest': manifest.digest if manifest else None},
              'exclude': [], 'fingerprint_before': None, 'fingerprint_after': None, 'changed_during_checks': [],
              'checks': [], 'result': report.RESULT_FAILED, 'reason': reason}
    return report.write(directory / report.FILE_NAME, record)


def latest_evidence(runs_directory, task):
    """Newest evidence file recorded for `task`; unreadable files cannot be attributed and are skipped."""
    newest = None
    for path in runs_directory.glob('*/' + EVIDENCE_DIRECTORY + '/' + report.FILE_NAME):
        try:
            if json.loads(path.read_text(encoding='utf-8')).get('task') != task:
                continue
            modified = path.stat().st_mtime_ns
        except (OSError, ValueError, AttributeError):
            continue
        if newest is None or modified > newest[0]:
            newest = (modified, path)
    return newest[1] if newest else None


def check_evidence(workspace, task, manifest, evidence_path):
    """Validate stored evidence against the trusted manifest and the current workspace. Returns (record, problem)."""
    try:
        record = report.load(evidence_path)
        current = fingerprint.compute(workspace, manifest.digest, exclusions(manifest, task))
    except (ValueError, OSError) as error:
        return None, str(error)
    return record, report.validate(record, manifest, current, task)
