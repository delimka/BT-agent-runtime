"""Execute one provider process, request checkpoints and terminate its process tree."""

import os
import signal
import subprocess
import time

from .events import terminal_outcome
from .quota import DEFAULT_QUOTA_GRACE, STOP_FILE, USAGE_POLL_SECONDS
from .state import atomic_write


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
    stopped_for_threshold = False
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
                    if process.poll() is None:
                        terminate_tree(process)
                        stopped_for_threshold = True
                    break
        except BaseException:
            # Timeout, Ctrl-C, or a failing usage check or stop-file write: never leave the agent running.
            terminate_tree(process)
            raise
    if watch is not None:
        watch()  # Record the final usage for the next provider choice; it does not relabel this outcome.
    outcome = terminal_outcome(stdout, stderr, process.returncode)
    return ('quota_threshold' if stopped_for_threshold else outcome), reason
