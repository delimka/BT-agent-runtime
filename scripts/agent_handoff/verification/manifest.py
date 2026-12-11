"""Read and validate the owner's check list; refuse a manifest that agents could edit. Runs nothing.

Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V001-manifest.md.
"""

from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import re

SCHEMA = 'agent-handoff/verification-manifest'
VERSION = 1
MAX_BYTES = 256 * 1024
MAX_CHECKS = 64
MAX_ARGS = 256
MAX_ARG_LENGTH = 4096
MAX_EXCLUDES = 256
MAX_TIMEOUT_SECONDS = 24 * 3600
ID_PATTERN = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\Z')
TOP_FIELDS = {'schema', 'version', 'checks', 'exclude'}
CHECK_FIELDS = {'id', 'argv', 'cwd', 'timeout_seconds', 'expect_exit_code'}
REQUIRED_CHECK_FIELDS = {'id', 'argv', 'timeout_seconds'}


class ManifestError(ValueError):
    """The manifest is missing, untrusted or malformed; verification must fail closed."""


@dataclass(frozen=True)
class Check:
    id: str
    argv: tuple
    cwd: str  # Workspace-relative POSIX path.
    timeout_seconds: float
    expect_exit_code: int


@dataclass(frozen=True)
class Manifest:
    path: Path
    digest: str  # sha256 of the exact bytes parsed.
    checks: tuple
    exclude: tuple  # Workspace-relative glob patterns; a trailing '/' names a directory.


def _reject_constant(value):
    raise ManifestError('Manifest numbers must be finite; found ' + value + '.')


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ManifestError('Manifest repeats the key ' + json.dumps(key) + '.')
        result[key] = value
    return result


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _relative(value, what, allow_dot=True):
    """Validate a workspace-relative POSIX path or pattern; it may not climb out or name a drive."""
    if not isinstance(value, str) or not value or '\0' in value or len(value) > MAX_ARG_LENGTH:
        raise ManifestError(what + ' must be a non-empty string.')
    if '\\' in value or value.startswith('/') or re.match(r'[A-Za-z]:', value):
        raise ManifestError(what + ' must be a relative path with forward slashes: ' + json.dumps(value) + '.')
    parts = value.rstrip('/').split('/')
    if '..' in parts or (not allow_dot and parts == ['.']):
        raise ManifestError(what + ' may not leave the workspace: ' + json.dumps(value) + '.')
    return value


def _check(raw, index):
    where = 'Check ' + str(index + 1)
    if not isinstance(raw, dict):
        raise ManifestError(where + ' must be an object.')
    unknown = set(raw) - CHECK_FIELDS
    if unknown:
        raise ManifestError(where + ' has unknown fields: ' + ', '.join(sorted(unknown)) + '.')
    missing = REQUIRED_CHECK_FIELDS - set(raw)
    if missing:
        raise ManifestError(where + ' is missing: ' + ', '.join(sorted(missing)) + '.')
    check_id = raw['id']
    if not isinstance(check_id, str) or not ID_PATTERN.match(check_id):
        raise ManifestError(where + ' id must match ' + ID_PATTERN.pattern + '.')
    argv = raw['argv']
    if not isinstance(argv, list) or not 1 <= len(argv) <= MAX_ARGS:
        raise ManifestError(where + ' argv must be a list of 1-' + str(MAX_ARGS) + ' strings; shell strings are '
                            'not accepted.')
    for argument in argv:
        if not isinstance(argument, str) or '\0' in argument or len(argument) > MAX_ARG_LENGTH:
            raise ManifestError(where + ' argv entries must be strings without NUL characters.')
    program = argv[0]
    if not program.strip():
        raise ManifestError(where + ' argv[0] must name a program.')
    if not os.path.isabs(program) and ('/' in program or '\\' in program):
        # A relative program path is resolved from the check's cwd and must stay in the workspace.
        _relative(program, where + ' argv[0]', allow_dot=False)
    cwd = _relative(raw.get('cwd', '.'), where + ' cwd')
    timeout = raw['timeout_seconds']
    if (not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or not math.isfinite(timeout)
            or not 0 < timeout <= MAX_TIMEOUT_SECONDS):
        raise ManifestError(where + ' timeout_seconds must be greater than 0 and at most '
                            + str(MAX_TIMEOUT_SECONDS) + '.')
    expected = raw.get('expect_exit_code', 0)
    if not _is_int(expected) or not -2 ** 31 <= expected < 2 ** 32:
        raise ManifestError(where + ' expect_exit_code must be an integer.')
    return Check(check_id, tuple(argv), cwd, float(timeout), expected)


def parse(data, path=Path('<memory>')):
    """Validate manifest bytes. Returns a Manifest; raises ManifestError for anything unexpected."""
    if len(data) > MAX_BYTES:
        raise ManifestError('Manifest is larger than ' + str(MAX_BYTES) + ' bytes.')
    try:
        raw = json.loads(data.decode('utf-8'), object_pairs_hook=_object, parse_constant=_reject_constant)
    except UnicodeDecodeError:
        raise ManifestError('Manifest must be UTF-8 JSON.') from None
    except json.JSONDecodeError as error:
        raise ManifestError('Manifest is not valid JSON: ' + error.msg + ' at line ' + str(error.lineno)
                            + '.') from None
    if not isinstance(raw, dict):
        raise ManifestError('Manifest must be a JSON object.')
    unknown = set(raw) - TOP_FIELDS
    if unknown:
        raise ManifestError('Manifest has unknown fields: ' + ', '.join(sorted(unknown)) + '.')
    if raw.get('schema') != SCHEMA:
        raise ManifestError('Manifest schema must be ' + json.dumps(SCHEMA) + '.')
    if not _is_int(raw.get('version')) or raw['version'] != VERSION:
        raise ManifestError('Unsupported manifest version; this runtime reads version ' + str(VERSION) + '.')
    checks = raw.get('checks')
    if not isinstance(checks, list) or not 1 <= len(checks) <= MAX_CHECKS:
        raise ManifestError('Manifest needs 1-' + str(MAX_CHECKS) + ' checks.')
    parsed = tuple(_check(item, index) for index, item in enumerate(checks))
    ids = [check.id for check in parsed]
    duplicates = sorted({check_id for check_id in ids if ids.count(check_id) > 1})
    if duplicates:
        raise ManifestError('Manifest repeats check ids: ' + ', '.join(duplicates) + '.')
    exclude = raw.get('exclude', [])
    if not isinstance(exclude, list) or len(exclude) > MAX_EXCLUDES:
        raise ManifestError('Manifest exclude must be a list of at most ' + str(MAX_EXCLUDES) + ' patterns.')
    patterns = tuple(_relative(pattern, 'Exclude pattern', allow_dot=False) for pattern in exclude)
    if len(set(patterns)) != len(patterns):
        raise ManifestError('Manifest repeats an exclude pattern.')
    return Manifest(path, 'sha256:' + hashlib.sha256(data).hexdigest(), parsed, patterns)


def _inside(path, root):
    return path == root or path.is_relative_to(root)


def load_trusted(value, untrusted_roots):
    """Load a manifest that agents cannot edit: it must live outside every agent-writable root.

    Both the path as given and its resolved target are checked, so a link inside or outside a writable root
    cannot redirect the runner. The digest covers the exact bytes that were parsed.
    """
    given = Path(os.path.abspath(value))
    try:
        resolved = given.resolve(strict=True)
    except OSError:
        raise ManifestError('Verification manifest not found: ' + str(given)) from None
    for root in untrusted_roots:
        root = Path(root).resolve()
        if _inside(given, root) or _inside(resolved, root):
            raise ManifestError('Verification manifest must be outside the workspace, repository and every '
                                '--write-dir, where agents cannot edit it: ' + str(given))
    if not resolved.is_file():
        raise ManifestError('Verification manifest must be a regular file: ' + str(given))
    try:
        data = resolved.read_bytes()
    except OSError as error:
        raise ManifestError('Verification manifest could not be read: ' + str(error)) from None
    return parse(data, resolved)
