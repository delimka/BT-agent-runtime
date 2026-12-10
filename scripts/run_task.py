#!/usr/bin/env python3
"""Run one approved file-backed task with bounded Claude/Codex quota fallback."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

START = '<!-- agent-run:start -->'
END = '<!-- agent-run:end -->'
# Allowlist: every other status (review, waiting_for_approval, parked, custom gates...) stops the runner.
RUNNABLE = {'todo', 'in_progress', 'waiting_for_quota'}
CLAUDE_QUOTA_ERRORS = {'rate_limit'}
CODEX_QUOTA_CODE = re.compile(r'usage_limit_(?:reached|exceeded)$')
# Subscription quota phrasing of Claude Code and Codex. Matched only against a provider's terminal error,
# never against transcripts. Generic "rate limit exceeded" is transient or third-party (e.g. GitHub API).
APOSTROPHE = "(?:'|\u2019)?"
QUOTA_TEXT = re.compile(
    r'\byou' + APOSTROPHE + r've hit your (?:[\w-]+ ){0,3}limit'
    r'|\byou' + APOSTROPHE + r've reached your (?:[\w-]+ ){0,2}usage limit'
    r'|\b(?:5-hour|five-hour|session|daily|weekly|monthly|opus|sonnet|haiku|fable|usage)(?: [\w-]+)? limit '
    r'(?:reached|exceeded|hit)\b'
    r'|\byou' + APOSTROPHE + r're out of (?:extra )?usage\b'
    r'|\b(?:org|organization|workspace) is out of (?:usage|credits)\b', re.I)
NOT_QUOTA_TEXT = re.compile(r'not your usage limit', re.I)
SAFE_CLAUDE_MODES = ('acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'plan')
DEFAULT_CLAUDE_MODE = 'acceptEdits'
REFUSED_ENV_FLAGS = ('CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY')
REFUSED_ENV_VALUES = ('OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
                      'ANTHROPIC_BASE_URL')
REPLACE_RETRIES = (0.05, 0.1, 0.2, 0.4, 0.8)
DEFAULT_QUOTA_THRESHOLD = 0.85
THRESHOLD_ENV = 'AGENT_RUNNER_QUOTA_THRESHOLD'
DEFAULT_QUOTA_GRACE = 900
USAGE_POLL_SECONDS = 15
WEEKLY = 'seven_day'
WINDOW_NAMES = {300: 'five_hour', 10080: WEEKLY}
STOP_FILE = 'quota-threshold.txt'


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


def command_for(name, explicit=None):
    found = explicit or shutil.which(name)
    if not found and name == 'claude' and os.name == 'nt':
        candidate = Path.home() / '.local/bin/claude.exe'
        found = str(candidate) if candidate.is_file() else None
    if not found:
        raise ValueError(name + ' CLI not found; supply --' + name + '-cli.')
    path = Path(found).resolve()
    if not path.is_file():
        raise ValueError('CLI executable does not exist: ' + str(path))
    if path.suffix.lower() in {'.cmd', '.bat'}:
        path = path.with_suffix('.ps1')
    if path.suffix.lower() == '.ps1':
        shell = shutil.which('pwsh') or shutil.which('powershell')
        if not shell or not path.is_file():
            raise ValueError('Windows npm CLI requires its companion .ps1 and PowerShell.')
        return [shell, '-NoLogo', '-NoProfile', '-File', str(path)]
    if path.suffix.lower() == '.py':
        return [sys.executable, str(path)]
    return [str(path)]


def check_environment():
    for variable in REFUSED_ENV_FLAGS:
        if os.environ.get(variable, '').strip().lower() not in ('', '0', 'false'):
            raise ValueError('Subscription-only runner refuses configured ' + variable + '.')
    for variable in REFUSED_ENV_VALUES:
        if os.environ.get(variable, '').strip():
            raise ValueError('Subscription-only runner refuses configured ' + variable + '.')


def check_claude_mode(mode, command, workspace):
    if mode == 'bypassPermissions' or mode not in SAFE_CLAUDE_MODES:
        raise ValueError('Unsupported Claude permission mode; bypass modes are refused.')
    result = subprocess.run(command + ['--help'], cwd=workspace, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=30)
    found = re.search(r'--permission-mode\b[^(]*\(choices:([^)]*)\)', result.stdout, re.S)
    choices = set(re.findall(r'"([^"]+)"', found[1])) if found else set()
    if result.returncode or mode not in choices:
        raise ValueError('Installed Claude CLI does not list permission mode ' + mode + '.')


def check_subscription(provider, command, workspace):
    check_environment()
    args = ['auth', 'status'] if provider == 'claude' else ['login', 'status']
    result = subprocess.run(command + args, cwd=workspace, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=30)
    if provider == 'claude':
        try:
            info = json.loads(result.stdout)
        except json.JSONDecodeError:
            info = {}
        accepted = isinstance(info, dict) and info.get('loggedIn') is True and info.get('authMethod') == 'claude.ai'
    else:
        accepted = 'logged in using chatgpt' in (result.stdout + result.stderr).lower()
    if result.returncode or not accepted:
        raise ValueError(provider + ' subscription login could not be verified; check CLI login/configuration.')


def invocation(provider, command, write_dirs, claude_mode):
    if provider == 'claude':
        # Always explicit, so a user-level bypass default is never inherited.
        result = command + ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', claude_mode]
    else:
        result = command + ['exec', '--json', '--sandbox', 'workspace-write',
                            '-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"']
    for path in write_dirs:
        result += ['--add-dir', str(path)]
    return result + (['-'] if provider == 'codex' else [])


def initialize(workspace, handoff, settings_path):
    relative = handoff.relative_to(workspace).as_posix()
    logs = (handoff.parent / '.agent-runs').relative_to(workspace).as_posix()
    tracked = subprocess.run(['git', 'ls-files', '--', relative, logs], cwd=workspace,
                             capture_output=True, timeout=15)
    if tracked.returncode or tracked.stdout.strip():
        raise ValueError('Use a Git workspace with an untracked private handoff/log location.')
    if not handoff.exists():
        template = Path(__file__).resolve().parents[1] / 'assets/HANDOFF.md'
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


def quota_text(text):
    text = str(text)
    return bool(QUOTA_TEXT.search(text)) and not NOT_QUOTA_TEXT.search(text)


def terminal_outcome(stdout, stderr, returncode):
    quota, successful, failed, structured = False, False, bool(returncode), False
    claude_quota = False
    for line in stdout.read_text(encoding='utf-8', errors='replace').splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'assistant':
            # Claude marks a failed API request with a structured error; a later normal turn clears it.
            claude_quota = event.get('error') in CLAUDE_QUOTA_ERRORS and not NOT_QUOTA_TEXT.search(
                json.dumps(event.get('message', ''), ensure_ascii=False))
            if claude_quota:
                structured = True
                quota, successful, failed = True, False, True
            else:
                quota = False
        elif kind == 'result':
            structured = True
            successful = not event.get('is_error', False) and event.get('subtype') == 'success'
            failed = not successful
            detail = str(event.get('result') or event.get('errors') or '')
            quota = failed and not NOT_QUOTA_TEXT.search(detail) and (claude_quota or quota_text(detail))
        elif kind == 'turn.completed':
            structured = True
            successful, failed, quota = True, False, False
        elif kind in ('turn.failed', 'error'):
            structured = True
            error = event.get('error', event)
            if not isinstance(error, dict):
                error = {'message': str(error)}
            code = str(error.get('code') or '')
            quota = bool(CODEX_QUOTA_CODE.search(code)) or quota_text(error.get('message', ''))
            successful, failed = False, True
    if successful and returncode == 0:
        return 'success'
    if returncode and not structured:
        # Without structured events, only the provider's final error line counts, not retry logs.
        lines = [line.strip() for line in stderr.read_text(encoding='utf-8', errors='replace').splitlines()]
        lines = [line for line in lines if line]
        quota = bool(lines) and quota_text(lines[-1])
    return 'quota' if quota and failed else 'failed'


def window_name(minutes):
    return WINDOW_NAMES.get(minutes, 'window_' + str(minutes) + 'm')


def number(value):
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def usage_from_event(event):
    """Return {window: {'used': 0-1 fraction, 'resets_at': epoch s or None}} from one provider event."""
    if not isinstance(event, dict):
        return {}
    windows = {}
    if event.get('type') == 'rate_limit_event':
        # Claude: rate_limit_info.unifiedWindows.<name>.{utilization (0-1), resetsAt, status}.
        info = event.get('rate_limit_info')
        info = info if isinstance(info, dict) else {}
        found = info.get('unifiedWindows')
        if not isinstance(found, dict) and info.get('rateLimitType'):
            found = {info['rateLimitType']: info}
        for name, window in (found or {}).items():
            if not isinstance(window, dict):
                continue
            used = number(window.get('utilization'))
            if window.get('status') == 'rejected':
                used = max(used or 0.0, 1.0)
            if used is not None:
                windows[str(name)] = {'used': used, 'resets_at': number(window.get('resetsAt'))}
        return windows
    # Codex: event_msg/token_count payload (rollout file) or the same payload on stdout.
    payload = event.get('payload') if event.get('type') == 'event_msg' else event
    if not isinstance(payload, dict) or payload.get('type') != 'token_count':
        return {}
    limits = payload.get('rate_limits')
    for window in (limits.values() if isinstance(limits, dict) else ()):
        if not isinstance(window, dict):
            continue
        used, minutes = number(window.get('used_percent')), number(window.get('window_minutes'))
        if used is not None and minutes is not None:
            windows[window_name(int(minutes))] = {'used': used / 100, 'resets_at': number(window.get('resets_at'))}
    return windows


def usage_from_lines(lines):
    """Latest value of every window reported in a JSONL stream."""
    windows = {}
    for line in lines:
        if 'rate_limit' not in line:
            continue
        try:
            windows.update(usage_from_event(json.loads(line)))
        except json.JSONDecodeError:
            continue
    return windows


def read_lines(path):
    try:
        return path.read_text(encoding='utf-8', errors='replace').splitlines()
    except OSError:
        return []


def codex_rollouts(since=None, limit=3):
    """Newest Codex rollout files; Codex records rate limits there on every token_count event."""
    root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
    found = []
    for day in sorted(root.glob('[0-9]*/[0-9]*/[0-9]*'), reverse=True)[:3]:
        for path in day.glob('rollout-*.jsonl'):
            try:
                modified = path.stat().st_mtime
            except OSError:
                continue
            if since is None or modified >= since:
                found.append((modified, path))
    return [path for _, path in sorted(found, reverse=True)[:limit]]


def observed_usage(provider, directory, stdout=None, since=None):
    """Latest known usage: the run's own stdout, Codex rollout files, then the runner's saved snapshot."""
    windows = {}
    cache = load_usage(directory).get(provider, {})
    # A cached window without a reset time can never expire, so only live reports may use one.
    windows.update({name: window for name, window in cache.get('windows', {}).items()
                    if window.get('resets_at') is not None})
    if provider == 'codex':
        for path in reversed(codex_rollouts(since)):
            windows.update(usage_from_lines(read_lines(path)))
    if stdout is not None:
        windows.update(usage_from_lines(read_lines(stdout)))
    return windows


_warned_usage = set()


def valid_window(window):
    return (isinstance(window, dict) and number(window.get('used')) is not None
            and (window.get('resets_at') is None or number(window.get('resets_at')) is not None))


def load_usage(directory):
    """The runner's usage cache; a damaged or wrong-shaped file counts as no cache."""
    path = directory / 'usage.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        data = None
    valid = isinstance(data, dict) and all(
        isinstance(entry, dict) and isinstance(entry.get('windows'), dict)
        and all(valid_window(window) for window in entry['windows'].values())
        for entry in data.values())
    if valid:
        return data
    if str(path) not in _warned_usage:
        _warned_usage.add(str(path))
        print('Ignoring unreadable usage cache: ' + str(path), file=sys.stderr, flush=True)
    return {}


def save_usage(directory, provider, windows):
    if not windows:
        return
    data = load_usage(directory)
    data[provider] = {'observed_utc': now(), 'windows': windows}
    atomic_write(directory / 'usage.json', json.dumps(data, indent=2) + '\n')


def current_used(window, clock=None):
    """A window whose reset time has passed counts as unused."""
    reset = window.get('resets_at')
    if reset is not None and reset <= (clock if clock is not None else time.time()):
        return 0.0
    return window.get('used', 0.0)


def over_threshold(windows, threshold, clock=None):
    """Describe the first window at or above the threshold, or return None."""
    for name, window in sorted(windows.items()):
        used = current_used(window, clock)
        if used >= threshold:
            return name + ' ' + format(used, '.0%') + ' used (threshold ' + format(threshold, '.0%') + ')'
    return None


def weekly_headroom(windows, clock=None):
    window = windows.get(WEEKLY)
    return None if window is None else 1.0 - current_used(window, clock)


def order_providers(start, usage, threshold, clock=None):
    """Providers to try: under-threshold first, more weekly headroom first when both are known."""
    providers = [start, 'codex' if start == 'claude' else 'claude']
    headroom = [weekly_headroom(usage[provider], clock) for provider in providers]
    if None not in headroom and headroom[1] > headroom[0]:
        providers.reverse()
    return sorted(providers, key=lambda provider: over_threshold(usage[provider], threshold, clock) is not None)


def terminate_tree(process):
    if process.poll() is not None:
        return
    if os.name == 'nt':
        try:
            denied = subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                                    capture_output=True, timeout=15).returncode != 0
        except (OSError, subprocess.TimeoutExpired):
            denied = True
        if denied and process.poll() is None:
            process.kill()
            process.wait(timeout=15)
            raise OSError('Process-tree termination was denied; inspect any descendants before retrying.')
    else:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
    process.wait(timeout=15)


def execute(command, prompt, workspace, run, provider, timeout, watch=None, grace=DEFAULT_QUOTA_GRACE,
            poll=USAGE_POLL_SECONDS):
    """Run one provider. Returns (outcome, threshold reason or None).

    When watch() reports a crossed usage threshold, the runner writes STOP_FILE so the agent finishes its
    current step, checkpoints and stops; after `grace` seconds the process tree is stopped.
    """
    stdout, stderr = run / (provider + '.jsonl'), run / (provider + '.stderr.log')
    options = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
    reason = None  # Set only when the stop request was written during this run.
    with stdout.open('w', encoding='utf-8') as out, stderr.open('w', encoding='utf-8') as err:
        process = subprocess.Popen(command, cwd=workspace, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                   text=True, encoding='utf-8', **options)
        try:
            try:
                process.stdin.write(prompt)
                process.stdin.close()
            except OSError:
                pass  # The CLI exited before reading its prompt; its exit status and output decide below.
            deadline, stop_by = time.monotonic() + timeout, None
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, timeout)
                try:
                    process.wait(timeout=min(poll, remaining))
                    break
                except subprocess.TimeoutExpired:
                    pass
                if watch is not None and reason is None:
                    crossed = watch()
                    if crossed:
                        atomic_write(run / STOP_FILE, crossed + '\n')
                        reason = crossed
                        print(provider + ': ' + reason + '; asked the agent to checkpoint and stop.', flush=True)
                        stop_by = time.monotonic() + grace
                if stop_by is not None and time.monotonic() >= stop_by:
                    terminate_tree(process)
                    break
        except BaseException:
            # Timeout, Ctrl-C, or a failing usage check or stop-file write: never leave the agent running.
            terminate_tree(process)
            raise
    if watch is not None:
        watch()  # Record the final usage for the next provider choice; it does not relabel this outcome.
    return terminal_outcome(stdout, stderr, process.returncode), reason


def run(args):
    workspace = args.workspace.resolve()
    settings_path = within(workspace, args.settings)
    if settings_path.is_file():
        settings = json.loads(settings_path.read_text(encoding='utf-8-sig'))
        allowed = {'claude_cli', 'codex_cli', 'claude_mode'}
        if not isinstance(settings, dict) or set(settings) - allowed:
            raise ValueError('Local settings support only claude_cli, codex_cli and claude_mode.')
        for key, value in settings.items():
            if not isinstance(value, str):
                raise ValueError('Local settings values must be strings.')
            if getattr(args, key) is None:
                setattr(args, key, value)
    if args.claude_mode is None:
        args.claude_mode = DEFAULT_CLAUDE_MODE
    if args.claude_mode not in SAFE_CLAUDE_MODES:
        raise ValueError('Unsupported Claude permission mode; bypass modes are refused.')
    handoff = within(workspace, args.handoff)
    if args.init:
        initialize(workspace, handoff, settings_path)
        print('Initialized shared handoff: ' + str(handoff))
        return 0
    if args.doctor:
        for provider in ('claude', 'codex'):
            command = command_for(provider, getattr(args, provider + '_cli'))
            check_subscription(provider, command, workspace)
            if provider == 'claude':
                check_claude_mode(args.claude_mode, command, workspace)
            print(provider + ': subscription login verified')
        return 0
    if not args.task:
        raise ValueError('--task is required for a run.')
    task = within(workspace, args.task)
    if task == handoff:
        raise ValueError('Task and shared handoff must be separate files.')
    _, _, fields = frontmatter(task)
    if fields['status'] not in RUNNABLE:
        raise ValueError('Task is at a stopping gate: ' + fields['status'])
    if not handoff.is_file():
        raise ValueError('Shared handoff is missing; run --init first.')
    write_dirs = [path.resolve(strict=True) for path in args.write_dir]
    if any(not path.is_dir() for path in write_dirs):
        raise ValueError('--write-dir must name a directory.')
    providers = [args.start, 'codex' if args.start == 'claude' else 'claude']
    directory = within(workspace, handoff.parent / '.agent-runs')
    usage = {provider: observed_usage(provider, directory) for provider in providers}
    providers = order_providers(args.start, usage, args.quota_threshold)
    if args.dry_run:
        for provider in providers:
            command = command_for(provider, getattr(args, provider + '_cli'))
            if provider == 'claude':
                check_claude_mode(args.claude_mode, command, workspace)
            print(json.dumps(invocation(provider, command, write_dirs, args.claude_mode)))
        return 0
    private_paths = [handoff.relative_to(workspace).as_posix(),
                     (directory / 'privacy-check').relative_to(workspace).as_posix()]
    ignored = subprocess.run(['git', 'check-ignore', '-z', '--stdin'], cwd=workspace,
                             input=('\0'.join(private_paths) + '\0').encode('utf-8'),
                             capture_output=True, timeout=15)
    if ignored.returncode or set(ignored.stdout.decode('utf-8').split('\0')[:-1]) != set(private_paths):
        raise ValueError('Shared handoff and logs must be Git-ignored; run --init first.')
    with runner_lock(directory):
        run_dir = directory / uuid.uuid4().hex
        run_dir.mkdir(mode=0o700)
        attempts = []
        for provider in providers:
            _, _, before = frontmatter(task)
            if before['status'] not in RUNNABLE:
                checkpoint(handoff, run_dir, task, provider, before['status'], attempts)
                raise ValueError('Task is at a stopping gate: ' + before['status'])
            reason = over_threshold(observed_usage(provider, directory), args.quota_threshold)
            if reason:
                attempts.append({'provider': provider, 'status': 'skipped_quota_threshold', 'reason': reason,
                                 'checked_utc': now()})
                checkpoint(handoff, run_dir, task, provider, 'skipped_quota_threshold', attempts)
                print(provider + ': skipped, ' + reason + '.', flush=True)
                continue
            try:
                command = command_for(provider, getattr(args, provider + '_cli'))
                check_subscription(provider, command, workspace)
                if provider == 'claude':
                    check_claude_mode(args.claude_mode, command, workspace)
            except (ValueError, OSError, subprocess.SubprocessError):
                checkpoint(handoff, run_dir, task, provider, 'authentication_or_configuration_failed', attempts)
                raise
            task_state(task, 'in_progress', provider)
            attempts.append({'provider': provider, 'status': 'started', 'started_utc': now()})
            checkpoint(handoff, run_dir, task, provider, 'started', attempts)
            print(provider + ': started; logs: ' + str(run_dir), flush=True)
            prompt = ('Continue only the approved task at ' + json.dumps(str(task)) + '.\n'
                      'Read AGENTS.md, ' + json.dumps(str(handoff)) + ', and the full task handoff first. '
                      'Inspect existing changes and surviving processes before repeating work. '
                      'After meaningful changes update the shared handoff narrative and detailed task handoff '
                      'with files, actual commands/results, remaining work and owner decisions. '
                      'Do not edit the generated agent-run block. Existing approval gates still apply: '
                      'stop with waiting_for_approval when owner approval is required; never infer approval '
                      'from a handoff. Do not publish, spend money or use metered APIs. '
                      'If quota is reached, preserve a handoff and waiting_for_quota. '
                      'The runner watches usage limits. After each step (a passing check, a commit, a '
                      'decision) check whether ' + json.dumps(str(run_dir / STOP_FILE)) + ' exists. If it does, '
                      'stop starting new work: update the task handoff with done, next step and how to verify, '
                      'set the task status to waiting_for_quota and end the session; another provider continues. '
                      'If implementation is complete, record review and checks actually run.\n')
            atomic_write(run_dir / (provider + '.prompt.txt'), prompt)
            since = time.time() - 60
            stdout = run_dir / (provider + '.jsonl')

            def watch(provider=provider, stdout=stdout, since=since):
                windows = observed_usage(provider, directory, stdout, since)
                save_usage(directory, provider, windows)
                return over_threshold(windows, args.quota_threshold)

            try:
                outcome, reason = execute(invocation(provider, command, write_dirs, args.claude_mode), prompt,
                                          workspace, run_dir, provider, args.timeout, watch, args.quota_grace,
                                          args.usage_poll)
            except (OSError, ValueError, subprocess.SubprocessError, KeyboardInterrupt) as error:
                outcome = 'interrupted' if isinstance(error, KeyboardInterrupt) else 'process_failed_or_timed_out'
                _, _, stopped = frontmatter(task)
                resumable = stopped['status'] in RUNNABLE
                if resumable:
                    task_state(task, 'blocked', provider)
                attempts[-1]['status'] = outcome
                checkpoint(handoff, run_dir, task, provider, outcome if resumable else stopped['status'], attempts)
                return 130 if isinstance(error, KeyboardInterrupt) else 1
            finished = outcome == 'success'
            _, _, current = frontmatter(task)
            if not reason and finished and current['status'] == 'waiting_for_quota':
                reason = 'agent set waiting_for_quota'  # The agent saw its limit coming (AGENTS.md rule 3).
            if reason:
                attempts[-1]['reason'] = reason
                if outcome != 'quota':
                    outcome = 'quota_threshold'
            attempts[-1]['status'] = outcome
            if current['status'] not in RUNNABLE:
                # Never overwrite a gate or switch providers: the agent or owner chose this status.
                checkpoint(handoff, run_dir, task, provider, current['status'], attempts)
                return 0 if finished else 1
            if outcome in ('quota', 'quota_threshold'):
                task_state(task, 'waiting_for_quota', provider)
                checkpoint(handoff, run_dir, task, provider, 'waiting_for_quota', attempts)
                print(provider + ': ' + (reason or 'quota reached') + '; checking alternate provider.', flush=True)
                continue
            if outcome != 'success':
                task_state(task, 'blocked', provider)
            checkpoint(handoff, run_dir, task, provider, outcome, attempts)
            return 0 if outcome == 'success' else 1
        _, _, final = frontmatter(task)
        if final['status'] != 'waiting_for_quota':
            task_state(task, 'waiting_for_quota', final['provider'])
        checkpoint(handoff, run_dir, task, final['provider'], 'waiting_for_quota', attempts)
        return 75


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', type=Path, default=Path.cwd())
    parser.add_argument('--handoff', type=Path, default=Path('docs/HANDOFF.md'))
    parser.add_argument('--settings', type=Path, default=Path('docs/agent-runner.local.json'))
    parser.add_argument('--task', type=Path)
    parser.add_argument('--start', choices=('claude', 'codex'), default='claude')
    parser.add_argument('--claude-cli')
    parser.add_argument('--codex-cli')
    parser.add_argument('--claude-mode', help='Claude permission mode (default: acceptEdits; bypass is refused)')
    parser.add_argument('--write-dir', type=Path, action='append', default=[])
    parser.add_argument('--timeout', type=float, default=3600)
    parser.add_argument('--quota-threshold', type=float,
                        help='Used fraction (0-1] of any usage window at which work moves to the other provider '
                             '(default: $' + THRESHOLD_ENV + ' or ' + str(DEFAULT_QUOTA_THRESHOLD) + ')')
    parser.add_argument('--quota-grace', type=float, default=DEFAULT_QUOTA_GRACE,
                        help='Seconds the agent gets to finish its step after the threshold (default 900)')
    parser.add_argument('--usage-poll', type=float, default=USAGE_POLL_SECONDS,
                        help='Seconds between usage checks during a run (default 15)')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--init', action='store_true')
    mode.add_argument('--doctor', action='store_true')
    mode.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error('--timeout must be positive')
    if args.quota_threshold is None:
        try:
            args.quota_threshold = float(os.environ.get(THRESHOLD_ENV) or DEFAULT_QUOTA_THRESHOLD)
        except ValueError:
            parser.error(THRESHOLD_ENV + ' must be a number')
    if not 0 < args.quota_threshold <= 1:
        parser.error('quota threshold must be greater than 0 and at most 1')
    if args.quota_grace < 0 or args.usage_poll <= 0:
        parser.error('--quota-grace must be non-negative and --usage-poll positive')
    try:
        return run(args)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
