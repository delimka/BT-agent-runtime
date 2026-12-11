"""Persist task state, private run checkpoints and workspace initialization."""

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

START = '<!-- agent-run:start -->'
END = '<!-- agent-run:end -->'
# Allowlist: every other status (review, waiting_for_approval, parked, custom gates...) stops the runner.
RUNNABLE = {'todo', 'in_progress', 'waiting_for_quota'}
# An agent's request for review; with a verification manifest it stands only after trusted checks pass.
REVIEW = 'review'
REPLACE_RETRIES = (0.05, 0.1, 0.2, 0.4, 0.8)


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def atomic_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        for delay in REPLACE_RETRIES + (None,):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                # Sync clients and editors can hold the target briefly on Windows.
                if delay is None:
                    raise
                time.sleep(delay)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def frontmatter(path):
    text = path.read_text(encoding='utf-8-sig')
    match = re.match(r'\A---\n(.*?)\n---(?:\n|$)', text, re.S)
    if not match:
        raise ValueError('Task needs YAML front matter.')
    fields = {}
    for field in ('status', 'provider'):
        found = re.findall(r'^' + field + r':\s*([\w-]+)[ \t]*(?:#.*)?$', match[1], re.M)
        if len(found) != 1:
            raise ValueError('Task needs exactly one unquoted ' + field + ' field.')
        fields[field] = found[0]
    return text, match, fields


def task_state(path, status, provider):
    text, match, _ = frontmatter(path)
    header = match[1]
    for key, value in (('status', status), ('provider', provider)):
        header = re.sub(r'^' + key + r':[^\n]*', key + ': ' + value, header, flags=re.M)
    atomic_write(path, text[:match.start(1)] + header + text[match.end(1):])


def within(workspace, value):
    path = (workspace / value).resolve()
    if not path.is_relative_to(workspace):
        raise ValueError('Task and shared handoff must stay inside the workspace.')
    return path


def initialize(workspace, handoff, settings_path):
    relative = handoff.relative_to(workspace).as_posix()
    logs = (handoff.parent / '.agent-runs').relative_to(workspace).as_posix()
    tracked = subprocess.run(['git', 'ls-files', '--', relative, logs], cwd=workspace,
                             capture_output=True, timeout=15)
    if tracked.returncode or tracked.stdout.strip():
        raise ValueError('Use a Git workspace with an untracked private handoff/log location.')
    if not handoff.exists():
        template = Path(__file__).resolve().parents[2] / 'assets/HANDOFF.md'
        atomic_write(handoff, template.read_text(encoding='utf-8'))
    ignore = workspace / '.gitignore'
    text = ignore.read_text(encoding='utf-8') if ignore.exists() else ''
    for entry in ['/' + relative, '/' + logs + '/', '/' + settings_path.relative_to(workspace).as_posix()]:
        if entry not in text.splitlines():
            text = text.rstrip('\n') + '\n' + entry + '\n'
    atomic_write(ignore, text)


def checkpoint(handoff, run, task, provider, status, attempts):
    text = handoff.read_text(encoding='utf-8')
    record = {'updated_utc': now(), 'task': str(task), 'provider': provider, 'status': status,
              'run_directory': str(run), 'attempts': attempts}
    block = START + '\n```json\n' + json.dumps(record, indent=2) + '\n```\n' + END
    if text.count(START) != text.count(END) or text.count(START) > 1:
        raise ValueError('Shared handoff has malformed generated markers.')
    if START in text:
        begin, finish = text.index(START), text.index(END) + len(END)
        if finish <= begin:
            raise ValueError('Shared handoff markers are out of order.')
        text = text[:begin] + block + text[finish:]
    else:
        text = text.rstrip() + '\n\n' + block + '\n'
    atomic_write(handoff, text)
    atomic_write(run / 'state.json', json.dumps(record, indent=2) + '\n')


@contextmanager
def runner_lock(directory):
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / 'runner.lock'
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError('A runner lock exists; inspect ' + str(path) + ' before retrying.') from None
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump({'pid': os.getpid(), 'started_utc': now()}, stream)
        yield
    finally:
        path.unlink(missing_ok=True)
