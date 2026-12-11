"""Run one check without a shell, with a timeout and output limit, and record its outcome.

Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V002-executor.md.
"""

from dataclasses import asdict, dataclass
import os
from pathlib import Path
import subprocess
import time

from runtime_common.paths import inside
from runtime_common.processes import new_process_group, terminate_tree

OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024
DIAGNOSTIC_BYTES = 4096
POLL_SECONDS = 0.1
# cmd.exe interprets these inside a batch file's arguments; refuse rather than quote them.
BATCH_METACHARACTERS = set('%^&|<>"!\r\n')

PASSED = 'passed'
FAILED = 'failed'
MISSING_EXECUTABLE = 'missing_executable'
START_FAILED = 'start_failed'
TIMED_OUT = 'timed_out'
OUTPUT_LIMIT = 'output_limit_exceeded'
CANCELLED = 'cancelled'
OUTCOMES = (PASSED, FAILED, MISSING_EXECUTABLE, START_FAILED, TIMED_OUT, OUTPUT_LIMIT, CANCELLED)


@dataclass
class CheckResult:
    id: str
    argv: list
    executable: str  # Resolved program, or '' when it could not be resolved.
    cwd: str
    timeout_seconds: float
    expect_exit_code: int
    outcome: str
    exit_code: object  # int, or None when the process did not finish by itself.
    duration_seconds: float
    log: str  # Log file name inside the private log directory.
    output_bytes: int
    diagnostics: str  # Bounded tail of the output or the runner's own explanation; private.

    def record(self):
        return asdict(self)


def _candidates(path):
    if os.name != 'nt':
        yield path
        return
    # Windows runs only PATHEXT types; an extensionless `npm` beside `npm.cmd` is a shell script.
    extensions = [item.lower() for item in os.environ.get('PATHEXT', '.COM;.EXE;.BAT;.CMD').split(os.pathsep) if item]
    if path.suffix.lower() in extensions:
        yield path
    else:
        for extension in extensions:
            yield path.with_name(path.name + extension)


def _runnable(path):
    return path.is_file() and (os.name == 'nt' or os.access(path, os.X_OK))


def resolve_executable(program, cwd):
    """Find the program without consulting the runner's current directory."""
    if os.path.isabs(program) or '/' in program or '\\' in program:
        roots = [Path(program) if os.path.isabs(program) else cwd / program]
    else:
        roots = [Path(directory) / program for directory in os.environ.get('PATH', '').split(os.pathsep)
                 if directory and os.path.isabs(directory)]
    for root in roots:
        for candidate in _candidates(root):
            if _runnable(candidate):
                return candidate.resolve()
    return None


def _tail(path, size):
    try:
        with path.open('rb') as stream:
            stream.seek(max(0, size - DIAGNOSTIC_BYTES))
            return stream.read(DIAGNOSTIC_BYTES).decode('utf-8', errors='replace')
    except OSError:
        return ''


def run_check(check, workspace, log_dir, index, output_limit=OUTPUT_LIMIT_BYTES, poll=POLL_SECONDS):
    """Run one manifest check. Never raises for an ordinary failure; KeyboardInterrupt becomes `cancelled`."""
    log_dir.mkdir(parents=True, exist_ok=True)
    log = log_dir / ('{:02d}-{}.log'.format(index + 1, check.id))
    result = CheckResult(check.id, list(check.argv), '', check.cwd, check.timeout_seconds, check.expect_exit_code,
                         START_FAILED, None, 0.0, log.name, 0, '')
    workspace = workspace.resolve()
    try:
        cwd = (workspace / check.cwd).resolve(strict=True)
    except OSError:
        cwd = None
    if cwd is None or not cwd.is_dir() or not inside(cwd, workspace):
        result.diagnostics = 'Check cwd is missing or leaves the workspace: ' + check.cwd
        log.write_text(result.diagnostics + '\n', encoding='utf-8')
        return result
    executable = resolve_executable(check.argv[0], cwd)
    if executable is None:
        result.outcome = MISSING_EXECUTABLE
        result.diagnostics = 'Executable not found: ' + check.argv[0]
        log.write_text(result.diagnostics + '\n', encoding='utf-8')
        return result
    result.executable = str(executable)
    if executable.suffix.lower() in ('.bat', '.cmd') and any(
            set(argument) & BATCH_METACHARACTERS for argument in check.argv[1:]):
        result.diagnostics = 'Batch-file arguments may not contain cmd.exe metacharacters; run the real executable.'
        log.write_text(result.diagnostics + '\n', encoding='utf-8')
        return result
    started = time.monotonic()
    with log.open('wb') as output:
        try:
            process = subprocess.Popen([str(executable)] + list(check.argv[1:]), cwd=cwd, stdin=subprocess.DEVNULL,
                                       stdout=output, stderr=subprocess.STDOUT, **new_process_group())
        except FileNotFoundError:
            result.outcome = MISSING_EXECUTABLE
            result.diagnostics = 'Executable could not be started: ' + str(executable)
            return result
        except OSError as error:
            result.diagnostics = 'Check could not start: ' + type(error).__name__
            return result
        outcome = None
        try:
            deadline = started + check.timeout_seconds
            while True:
                try:
                    process.wait(timeout=max(0.0, min(poll, deadline - time.monotonic())))
                    break
                except subprocess.TimeoutExpired:
                    pass
                if os.fstat(output.fileno()).st_size > output_limit:
                    outcome = OUTPUT_LIMIT
                elif time.monotonic() >= deadline:
                    outcome = TIMED_OUT
                if outcome:
                    terminate_tree(process)
                    break
        except KeyboardInterrupt:
            outcome = CANCELLED
            terminate_tree(process)
        except BaseException:
            terminate_tree(process)
            raise
        result.duration_seconds = round(time.monotonic() - started, 3)
        if outcome is None and os.fstat(output.fileno()).st_size > output_limit:
            outcome = OUTPUT_LIMIT  # Finished between polls but still exceeded the bound.
        size = os.fstat(output.fileno()).st_size
        if size > output_limit:
            output.truncate(output_limit)
            size = output_limit
    result.output_bytes = size
    result.diagnostics = _tail(log, size)
    if outcome is None:
        result.exit_code = process.returncode
        outcome = PASSED if process.returncode == check.expect_exit_code else FAILED
    result.outcome = outcome
    return result
