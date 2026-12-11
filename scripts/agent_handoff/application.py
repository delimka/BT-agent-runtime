"""Coordinate one approved task through provider attempts and stopping gates."""

import json
import subprocess
import time
import uuid

from .processes import execute
from .providers import (
    DEFAULT_CLAUDE_MODE, SAFE_CLAUDE_MODES, check_claude_mode, check_subscription,
    command_for, invocation,
)
from .quota import STOP_FILE, observed_usage, order_providers, over_threshold, save_usage
from .state import (
    RUNNABLE, atomic_write, checkpoint, frontmatter, initialize, now, runner_lock, task_state, within,
)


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
            if reason and (outcome in ('quota', 'quota_threshold')
                           or (finished and current['status'] == 'waiting_for_quota')):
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
