"""Save check evidence and decide later whether it still proves a pass.

The digest detects corruption and interrupted writes; it is not a signature.
Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V004-evidence.md.
"""

import hashlib
import json
from pathlib import Path

from agent_handoff.state import atomic_write, now
from .executor import PASSED

SCHEMA = 'agent-handoff/verification-evidence'
VERSION = 1
FILE_NAME = 'evidence.json'
RESULT_PASSED = 'passed'
RESULT_FAILED = 'failed'
RESULT_CANCELLED = 'cancelled'
FIELDS = {'schema', 'version', 'run_id', 'task', 'created_utc', 'manifest', 'exclude', 'fingerprint_before',
          'fingerprint_after', 'changed_during_checks', 'checks', 'result', 'reason', 'record_digest'}
SUMMARY_CHECK_FIELDS = ('id', 'outcome', 'exit_code', 'duration_seconds')


class EvidenceError(ValueError):
    """The evidence record is missing, corrupt or not the version this runtime writes."""


def _canonical(record):
    content = {key: value for key, value in record.items() if key != 'record_digest'}
    return json.dumps(content, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode(
        'utf-8', errors='surrogateescape')


def passes(record, manifest_checks):
    """Recompute the verdict from the recorded outcomes. Returns (passed, reason)."""
    checks = record.get('checks')
    if not isinstance(checks, list):
        return False, 'evidence has no check list'
    expected = [check.id for check in manifest_checks]
    recorded = [check.get('id') if isinstance(check, dict) else None for check in checks]
    if recorded != expected:
        return False, 'evidence checks do not match the manifest'
    for check, rule in zip(checks, manifest_checks):
        if (check.get('outcome') != PASSED or check.get('exit_code') != rule.expect_exit_code
                or check.get('argv') != list(rule.argv) or check.get('cwd') != rule.cwd):
            return False, 'check ' + rule.id + ' ' + str(check.get('outcome'))
    before, after = record.get('fingerprint_before'), record.get('fingerprint_after')
    if not isinstance(before, dict) or not isinstance(after, dict) or not before.get('digest'):
        return False, 'evidence has no workspace fingerprint'
    if before.get('digest') != after.get('digest') or record.get('changed_during_checks'):
        return False, 'workspace changed during checks'
    return True, None


def build(run_id, task, manifest, exclude, before, after, changed, results, reason=None):
    record = {'schema': SCHEMA, 'version': VERSION, 'run_id': run_id, 'task': task, 'created_utc': now(),
              'manifest': {'path': str(manifest.path), 'digest': manifest.digest}, 'exclude': list(exclude),
              'fingerprint_before': before.record() if before else None,
              'fingerprint_after': after.record() if after else None,
              'changed_during_checks': list(changed), 'checks': [result.record() for result in results]}
    passed, failure = passes(record, manifest.checks)
    if reason is None and not passed:
        reason = failure
    record['result'] = RESULT_PASSED if passed and reason is None else RESULT_FAILED
    record['reason'] = reason
    return record


def write(path, record):
    record = dict(record)
    record['record_digest'] = 'sha256:' + hashlib.sha256(_canonical(record)).hexdigest()
    atomic_write(path, json.dumps(record, indent=2, sort_keys=True, ensure_ascii=False) + '\n')
    return record


def load(path):
    try:
        text = Path(path).read_text(encoding='utf-8')
    except FileNotFoundError:
        raise EvidenceError('Verification evidence is missing.') from None
    except (OSError, UnicodeDecodeError):
        raise EvidenceError('Verification evidence could not be read.') from None
    try:
        record = json.loads(text)
    except json.JSONDecodeError:
        raise EvidenceError('Verification evidence is corrupt.') from None
    if not isinstance(record, dict) or record.get('schema') != SCHEMA:
        raise EvidenceError('Verification evidence has an unknown format.')
    if record.get('version') != VERSION:
        raise EvidenceError('Unsupported verification evidence version.')
    if set(record) != FIELDS:
        raise EvidenceError('Verification evidence has missing or unknown fields.')
    if record['record_digest'] != 'sha256:' + hashlib.sha256(_canonical(record)).hexdigest():
        raise EvidenceError('Verification evidence is corrupt or was modified.')
    return record


def validate(record, manifest, current, task=None):
    """Return None if `record` is a pass for this manifest and the current fingerprint, else the reason."""
    if task is not None and record.get('task') != task:
        return 'evidence belongs to another task'
    if record.get('manifest', {}).get('digest') != manifest.digest:
        return 'evidence was produced with a different manifest'
    if record.get('result') != RESULT_PASSED:
        return 'checks did not pass: ' + str(record.get('reason'))
    passed, reason = passes(record, manifest.checks)
    if not passed:
        return reason
    after = record['fingerprint_after']
    if after.get('repository') != current.repository:
        return 'evidence belongs to another repository'
    if after.get('digest') != current.digest:
        return 'workspace changed after checks'
    return None


def summary(record, private_roots=()):
    """Shareable summary: ids, outcomes and digests only; no output, argv or absolute paths."""
    reason = record.get('reason')
    if reason:
        for root in private_roots:
            reason = reason.replace(str(root), '<private>')
    after = record.get('fingerprint_after') or record.get('fingerprint_before') or {}
    return {'result': record.get('result'), 'reason': reason, 'run_id': record.get('run_id'),
            'manifest_digest': record.get('manifest', {}).get('digest'), 'fingerprint': after.get('digest'),
            'head': after.get('head'), 'changed_during_checks': record.get('changed_during_checks', [])[:20],
            'checks': [{key: check.get(key) for key in SUMMARY_CHECK_FIELDS} for check in record.get('checks', [])]}
