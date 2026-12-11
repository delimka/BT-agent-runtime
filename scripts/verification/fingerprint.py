"""Hash the Git state the checks examined, so a later edit is detected.

Covers HEAD, the index and changed or untracked files; ignored and excluded files are not inputs.
Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V003-fingerprint.md.
"""

from dataclasses import dataclass, field
from fnmatch import fnmatchcase
import hashlib
import os
from pathlib import Path
import stat
import subprocess

from runtime_common.digest import canonical, sha256

VERSION = 1
GIT_TIMEOUT_SECONDS = 120


class FingerprintError(ValueError):
    """The workspace cannot be fingerprinted reliably; verification must fail closed."""


@dataclass(frozen=True)
class Fingerprint:
    repository: str
    head: str
    digest: str
    index: str
    worktree: dict = field(compare=False, repr=False)  # path -> content state, for reporting differences.

    def record(self):
        return {'repository': self.repository, 'head': self.head, 'digest': self.digest}


def _git(arguments, cwd):
    try:
        result = subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false',
                                 '-c', 'core.untrackedCache=false'] + arguments, cwd=cwd, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=GIT_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError) as error:
        raise FingerprintError('Git could not inspect the workspace: ' + type(error).__name__) from None
    return result


def _decode(raw):
    return raw.decode('utf-8', errors='surrogateescape')


def repository_root(workspace):
    result = _git(['rev-parse', '--show-toplevel'], workspace)
    if result.returncode:
        raise FingerprintError('Verification needs a Git workspace.')
    return Path(_decode(result.stdout).strip()).resolve()


def _excluded(path, patterns):
    parts = path.split('/')
    for pattern in patterns:
        if pattern.endswith('/'):
            # A directory pattern matches any parent directory of the path; '*' may span '/'.
            if any(fnmatchcase('/'.join(parts[:depth]), pattern[:-1]) for depth in range(1, len(parts))):
                return True
        elif fnmatchcase(path, pattern):
            return True
    return False


def _hidden_entries(top, skipped):
    """Tracked paths marked assume-unchanged or skip-worktree: Git would not report their edits."""
    listed = _git(['ls-files', '-v', '-z'], top)
    if listed.returncode:
        raise FingerprintError('Git could not list index flags.')
    hidden = []
    for entry in listed.stdout.split(b'\0'):
        if len(entry) > 2:
            tag, path = _decode(entry[:1]), _decode(entry[2:])
            if (tag.islower() or tag == 'S') and not skipped(path):
                hidden.append(path)
    return hidden


def _ignore_rules(top):
    """Private ignore rules outside the tree (info/exclude, core.excludesFile) decide what is an input."""
    digest = hashlib.sha256()
    found = _git(['rev-parse', '--git-path', 'info/exclude'], top)
    configured = _git(['config', '--path', '--get', 'core.excludesFile'], top)
    for result in (found, configured):
        name = _decode(result.stdout).strip() if result.returncode == 0 else ''
        digest.update(name.encode('utf-8', errors='surrogateescape') + b'\0')
        path = Path(name) if os.path.isabs(name) else top / name
        if name and path.is_file():
            digest.update(path.read_bytes())
        digest.update(b'\0')
    return digest.hexdigest()


def _content(path):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return 'missing'
    except OSError as error:
        raise FingerprintError('Could not read a workspace input: ' + type(error).__name__) from None
    if stat.S_ISLNK(info.st_mode):
        return 'link:' + hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest()
    if stat.S_ISDIR(info.st_mode):
        raise FingerprintError('A changed submodule or nested repository cannot be fingerprinted: '
                               + path.name + '; commit it or exclude it in the manifest.')
    if not stat.S_ISREG(info.st_mode):
        raise FingerprintError('Unsupported file type in the workspace: ' + path.name)
    digest = hashlib.sha256()
    try:
        with open(path, 'rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
    except OSError as error:
        raise FingerprintError('Could not read a workspace input: ' + type(error).__name__) from None
    executable = os.name != 'nt' and bool(info.st_mode & 0o111)
    return ('exec:' if executable else 'file:') + digest.hexdigest()


def _status_paths(raw):
    """Paths from `git status --porcelain=v1 -z`; a rename or copy contributes both names."""
    entries = raw.split(b'\0')
    paths, index = [], 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if not entry:
            continue
        if len(entry) < 4 or entry[2:3] != b' ':
            raise FingerprintError('Unexpected Git status output.')
        paths.append(_decode(entry[3:]))
        if entry[:1] in (b'R', b'C'):
            if index >= len(entries) or not entries[index]:
                raise FingerprintError('Unexpected Git rename output.')
            paths.append(_decode(entries[index]))
            index += 1
    return paths


def compute(workspace, manifest_digest, exclude):
    """Fingerprint the repository containing `workspace`; `exclude` is workspace-relative."""
    workspace = Path(workspace).resolve()
    top = repository_root(workspace)
    prefix = '' if workspace == top else workspace.relative_to(top).as_posix() + '/'

    def skipped(repository_path):
        return (bool(exclude) and repository_path.startswith(prefix)
                and _excluded(repository_path[len(prefix):], exclude))

    hidden = _hidden_entries(top, skipped)
    if hidden:
        raise FingerprintError('Git hides edits to ' + ', '.join(hidden[:5]) + ' (assume-unchanged or '
                               'skip-worktree); clear the flag with git update-index or exclude the path.')
    head = _git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], top)
    head = _decode(head.stdout).strip() if head.returncode == 0 else 'unborn'
    listed = _git(['ls-files', '--stage', '-z'], top)
    if listed.returncode:
        raise FingerprintError('Git could not list the index.')
    index = hashlib.sha256()
    for entry in sorted(listed.stdout.split(b'\0')):
        if entry and not skipped(_decode(entry.split(b'\t', 1)[-1])):
            index.update(entry + b'\0')
    status = _git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], top)
    if status.returncode:
        raise FingerprintError('Git could not report workspace status.')
    worktree = {}
    for path in sorted(set(_status_paths(status.stdout))):
        if not skipped(path):
            worktree[path] = _content(top / path)
    material = {'version': VERSION, 'repository': str(top), 'head': head, 'index': index.hexdigest(),
                'worktree': worktree, 'ignore_rules': _ignore_rules(top), 'manifest': manifest_digest,
                'exclude': sorted(exclude)}
    return Fingerprint(str(top), head, sha256(canonical(material)), index.hexdigest(), worktree)


def differences(before, after):
    """Human-readable list of what changed between two fingerprints of the same workspace."""
    changed = []
    if before.repository != after.repository:
        changed.append('repository')
    if before.head != after.head:
        changed.append('HEAD')
    if before.index != after.index:
        changed.append('index')
    for path in sorted(set(before.worktree) | set(after.worktree)):
        if before.worktree.get(path) != after.worktree.get(path):
            changed.append(path)
    if not changed and before.digest != after.digest:
        changed.append('manifest or exclusions')
    return changed
