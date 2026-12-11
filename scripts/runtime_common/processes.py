"""Start child processes in their own group and stop only that process tree."""

import os
import signal
import subprocess


def new_process_group():
    """Popen options that give the child its own group, so terminate_tree stops it and its descendants."""
    if os.name == 'nt':
        return {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP}
    return {'start_new_session': True}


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
            pass
        try:
            # Descendants that ignore SIGTERM outlive a leader that exits; stop the whole group.
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass  # The group is already gone.
    process.wait(timeout=15)
