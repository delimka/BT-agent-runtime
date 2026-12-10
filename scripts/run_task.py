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


def execute(command, prompt, workspace, run, provider, timeout):
    stdout, stderr = run / (provider + '.jsonl'), run / (provider + '.stderr.log')
    options = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
    with stdout.open('w', encoding='utf-8') as out, stderr.open('w', encoding='utf-8') as err:
        process = subprocess.Popen(command, cwd=workspace, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                   text=True, encoding='utf-8', **options)
        try:
            process.communicate(prompt, timeout=timeout)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            terminate_tree(process)
            raise
    return terminal_outcome(stdout, stderr, process.returncode)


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
    if args.dry_run:
        for provider in providers:
            command = command_for(provider, getattr(args, provider + '_cli'))
            if provider == 'claude':
                check_claude_mode(args.claude_mode, command, workspace)
            print(json.dumps(invocation(provider, command, write_dirs, args.claude_mode)))
        return 0
    directory = within(workspace, handoff.parent / '.agent-runs')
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
                      'If implementation is complete, record review and checks actually run.\n')
            atomic_write(run_dir / (provider + '.prompt.txt'), prompt)
            try:
                outcome = execute(invocation(provider, command, write_dirs, args.claude_mode), prompt,
                                  workspace, run_dir, provider, args.timeout)
            except (OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
                outcome = 'interrupted' if isinstance(error, KeyboardInterrupt) else 'process_failed_or_timed_out'
                _, _, stopped = frontmatter(task)
                resumable = stopped['status'] in RUNNABLE
                if resumable:
                    task_state(task, 'blocked', provider)
                attempts[-1]['status'] = outcome
                checkpoint(handoff, run_dir, task, provider, outcome if resumable else stopped['status'], attempts)
                return 130 if isinstance(error, KeyboardInterrupt) else 1
            attempts[-1]['status'] = outcome
            _, _, current = frontmatter(task)
            if current['status'] not in RUNNABLE:
                # Never overwrite a gate or switch providers: the agent or owner chose this status.
                checkpoint(handoff, run_dir, task, provider, current['status'], attempts)
                return 0 if outcome == 'success' else 1
            if outcome == 'quota':
                task_state(task, 'waiting_for_quota', provider)
                checkpoint(handoff, run_dir, task, provider, 'waiting_for_quota', attempts)
                print(provider + ': quota reached; checking alternate provider.', flush=True)
                continue
            if outcome != 'success':
                task_state(task, 'blocked', provider)
            checkpoint(handoff, run_dir, task, provider, outcome, attempts)
            return 0 if outcome == 'success' else 1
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
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--init', action='store_true')
    mode.add_argument('--doctor', action='store_true')
    mode.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error('--timeout must be positive')
    try:
        return run(args)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
