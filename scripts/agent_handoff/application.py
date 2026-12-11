"""Coordinate one approved task through provider attempts and stopping gates."""

import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

from runtime_common.files import atomic_write, now
from verification import gate, report
from verification.manifest import load_trusted

from .processes import execute
from .providers import (
    DEFAULT_CLAUDE_MODE, SAFE_CLAUDE_MODES, check_claude_mode, check_subscription,
    command_for, invocation,
)
from .quota import STOP_FILE, observed_usage, order_providers, over_threshold, save_usage
from .state import (
    REVIEW, RUNNABLE, checkpoint, claims_completion, frontmatter, initialize, runner_lock, task_state, within,
)


def review_unverified(task, handoff, run_dir, provider, attempts, reason):
    """A review request without a successful agent exit cannot reach the verified review result."""
    task_state(task, 'blocked', provider)
    attempts[-1]['verification'] = {'result': 'not_run', 'reason': reason}
    checkpoint(handoff, run_dir, task, provider, 'review_unverified', attempts)
    print(provider + ': review requested but not verified (' + reason + '); task blocked.', file=sys.stderr,
          flush=True)


def verified_review(args, workspace, task, handoff, run_dir, provider, attempts, roots, manifest, verify_root):
    """Run the trusted checks for a review request. Only fresh passing evidence keeps the task at review."""
    print(provider + ': review requested; running trusted checks.', flush=True)
    relative = task.relative_to(workspace).as_posix()
    try:
        record = gate.verify(verify_root, relative, args.verify_manifest, roots, manifest.digest, run_dir,
                             log=lambda message: print(message, flush=True), task_file=task)
    except BaseException as error:
        task_state(task, 'blocked', provider)
        cancelled = isinstance(error, KeyboardInterrupt)
        attempts[-1]['verification'] = {'result': 'cancelled' if cancelled else 'failed',
                                        'reason': type(error).__name__}
        checkpoint(handoff, run_dir, task, provider,
                   'verification_cancelled' if cancelled else 'verification_failed', attempts)
        if cancelled:
            return 130
        raise
    attempts[-1]['verification'] = report.summary(record, [verify_root, workspace, Path.home()])
    if record['result'] == report.RESULT_PASSED:
        if frontmatter(task)[2]['status'] != REVIEW:
            task_state(task, REVIEW, provider)  # A completion claim becomes a review; the owner decides.
        checkpoint(handoff, run_dir, task, provider, 'review_verified', attempts)
        print(provider + ': trusted checks passed; review evidence: '
              + str(run_dir / gate.EVIDENCE_DIRECTORY / report.FILE_NAME), flush=True)
        return 0
    task_state(task, 'blocked', provider)
    cancelled = record['result'] == report.RESULT_CANCELLED
    checkpoint(handoff, run_dir, task, provider,
               'verification_cancelled' if cancelled else 'verification_failed', attempts)
    print(provider + ': verification ' + record['result'] + ': ' + str(attempts[-1]['verification']['reason'])
          + '; task blocked. Logs: ' + str(run_dir / gate.EVIDENCE_DIRECTORY), file=sys.stderr, flush=True)
    return 130 if cancelled else 1


def check_evidence(workspace, task, directory, manifest, verify_root):
    relative = task.relative_to(workspace).as_posix()
    path = gate.latest_evidence(directory, relative)
    if path is None:
        print('No verification evidence for ' + relative + '.', file=sys.stderr)
        return 1
    record, problem = gate.check_evidence(verify_root, relative, manifest, path, task_file=task)
    if record is not None:
        print(json.dumps(report.summary(record, [verify_root, workspace, Path.home()]), indent=2))
    if problem:
        print('Evidence does not verify the current code: ' + problem, file=sys.stderr)
        return 1
    print('Evidence verifies the current code: ' + str(path))
    return 0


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
    write_dirs = [path.resolve(strict=True) for path in args.write_dir]
    if any(not path.is_dir() for path in write_dirs):
        raise ValueError('--write-dir must name a directory.')
    directory = within(workspace, handoff.parent / '.agent-runs')
    # Loaded before any model starts: an untrusted or malformed manifest stops the run here.
    manifest, roots, verify_root = None, [], workspace
    if args.verify_root is not None:
        if args.verify_manifest is None:
            raise ValueError('--verify-root requires --verify-manifest.')
        verify_root = args.verify_root.resolve(strict=True)
        if verify_root not in [workspace] + write_dirs:
            raise ValueError('--verify-root must be the workspace or one of the --write-dir directories.')
    if args.verify_manifest is not None:
        roots = gate.untrusted_roots(workspace, write_dirs)
        manifest = load_trusted(args.verify_manifest, roots)
        if write_dirs and args.verify_root is None:
            raise ValueError('With --write-dir, name the repository the checks cover with --verify-root.')
    if args.check_evidence:
        if manifest is None:
            raise ValueError('--check-evidence requires --verify-manifest.')
        return check_evidence(workspace, task, directory, manifest, verify_root)
    if fields['status'] not in RUNNABLE:
        raise ValueError('Task is at a stopping gate: ' + fields['status'])
    if not handoff.is_file():
        raise ValueError('Shared handoff is missing; run --init first.')
    providers = [args.start, 'codex' if args.start == 'claude' else 'claude']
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
                attempts[-1]['status'] = outcome
                if manifest is not None and claims_completion(stopped['status']):
                    review_unverified(task, handoff, run_dir, provider, attempts, 'provider ' + outcome)
                    return 130 if isinstance(error, KeyboardInterrupt) else 1
                if resumable:
                    task_state(task, 'blocked', provider)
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
            if manifest is not None and claims_completion(current['status']):
                # A review request is not a gate until trusted checks pass; nothing else runs checks.
                if not finished:
                    review_unverified(task, handoff, run_dir, provider, attempts, 'provider ' + outcome)
                    return 1
                return verified_review(args, workspace, task, handoff, run_dir, provider, attempts, roots,
                                       manifest, verify_root)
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
