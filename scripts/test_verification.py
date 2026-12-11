"""Verification tests; fake providers and fake checks only, no model, account or network."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True
import run_task  # noqa: E402
import test_run_task as runner_fixture  # noqa: E402
from agent_handoff import providers, quota, state  # noqa: E402
from runtime_common import processes as common_processes  # noqa: E402
from verification import executor, fingerprint, gate, manifest, report  # noqa: E402

# A trusted check. argv: action, marker file outside the workspace, then action arguments. cwd: workspace.
CHECK = r'''
import sys
import time
from pathlib import Path

action, marker = sys.argv[1], Path(sys.argv[2])
with marker.open('a') as stream:
    stream.write(action + '\n')
if action == 'pass':
    print('all good')
    sys.exit(0)
if action == 'fail':
    print('AssertionError: expected 2, got 3')
    sys.exit(3)
if action == 'exit':
    sys.exit(int(sys.argv[3]))
if action == 'sleep':
    time.sleep(30)
if action == 'touch':
    Path(sys.argv[3]).write_text('changed while checks ran')
    sys.exit(0)
if action == 'exists':
    sys.exit(0 if Path(sys.argv[3]).is_file() else 4)  # Proves which directory the check ran in.
if action == 'spam':
    while True:
        sys.stdout.write('x' * 65536)
        sys.stdout.flush()
sys.exit(99)
'''


def manifest_data(checks, **extra):
    data = {'schema': manifest.SCHEMA, 'version': manifest.VERSION, 'checks': checks}
    data.update(extra)
    return data


def encode(data):
    return json.dumps(data).encode('utf-8')


class GitWorkspace(unittest.TestCase):
    """A throwaway Git repository plus an owner directory outside it for trusted files."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='verification & ')
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.workspace, self.owner = root / 'work', root / 'owner'
        self.workspace.mkdir()
        self.owner.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.workspace)], check=True, capture_output=True)
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'core.autocrlf', 'false')
        (self.owner / 'check.py').write_text(CHECK)
        self.marker = self.owner / 'checks-ran.txt'

    def git(self, *args):
        return subprocess.run(['git'] + list(args), cwd=self.workspace, check=True, capture_output=True)

    def check(self, check_id, action, *args, timeout=30, **extra):
        entry = {'id': check_id, 'argv': [sys.executable, str(self.owner / 'check.py'), action, str(self.marker)]
                 + list(args), 'timeout_seconds': timeout}
        entry.update(extra)
        return entry

    def write_manifest(self, checks, name='manifest.json', **extra):
        path = self.owner / name
        path.write_bytes(encode(manifest_data(checks, **extra)))
        return path

    def ran(self):
        return self.marker.read_text().splitlines() if self.marker.exists() else []


class ManifestTests(unittest.TestCase):
    def valid(self, **check):
        entry = {'id': 'unit', 'argv': ['python', '-m', 'unittest'], 'timeout_seconds': 60}
        entry.update(check)
        return manifest_data([entry])

    def rejects(self, data, fragment):
        raw = data if isinstance(data, bytes) else encode(data)
        with self.assertRaises(manifest.ManifestError) as caught:
            manifest.parse(raw)
        self.assertIn(fragment, str(caught.exception))

    def test_valid_manifest_loads_with_defaults_and_digest(self):
        raw = encode(manifest_data([{'id': 'unit', 'argv': ['python', '-m', 'unittest'], 'timeout_seconds': 60},
                                    {'id': 'lint', 'argv': ['tools/lint'], 'cwd': 'app', 'timeout_seconds': 5.5,
                                     'expect_exit_code': 1}], exclude=['coverage.xml', 'reports/']))
        loaded = manifest.parse(raw)
        self.assertEqual([check.id for check in loaded.checks], ['unit', 'lint'])
        self.assertEqual(loaded.checks[0].cwd, '.')
        self.assertEqual(loaded.checks[0].expect_exit_code, 0)
        self.assertEqual(loaded.checks[1].argv, ('tools/lint',))
        self.assertEqual(loaded.exclude, ('coverage.xml', 'reports/'))
        self.assertTrue(loaded.digest.startswith('sha256:'))
        self.assertNotEqual(loaded.digest, manifest.parse(raw + b' ').digest)

    def test_malformed_manifests_fail_closed(self):
        cases = [
            (b'{"schema": ', 'not valid JSON'),
            (b'\xff\xfe', 'UTF-8'),
            (b'[]', 'JSON object'),
            (b'{"schema": "agent-handoff/verification-manifest", "schema": "x", "version": 1, "checks": []}',
             'repeats the key'),
            (dict(self.valid(), extra=1), 'unknown fields'),
            (dict(self.valid(), schema='other'), 'schema'),
            (dict(self.valid(), version=2), 'Unsupported manifest version'),
            (dict(self.valid(), version=True), 'Unsupported manifest version'),
            (manifest_data([]), '1-64 checks'),
            (self.valid(shell=True), 'unknown fields'),
            (manifest_data([{'id': 'unit', 'argv': ['x']}]), 'missing: timeout_seconds'),
            (self.valid(argv='python -m unittest'), 'shell strings'),
            (self.valid(argv=[]), 'argv must be a list'),
            (self.valid(argv=['python', 3]), 'argv entries'),
            (self.valid(argv=[' ']), 'argv[0]'),
            (self.valid(argv=['../outside/tool']), 'may not leave'),
            (self.valid(argv=['tools\\lint']), 'forward slashes'),
            (self.valid(cwd='../other'), 'may not leave'),
            (self.valid(cwd='/etc'), 'relative path'),
            (self.valid(cwd='C:/repo'), 'relative path'),
            (self.valid(timeout_seconds=0), 'timeout_seconds'),
            (self.valid(timeout_seconds=True), 'timeout_seconds'),
            (self.valid(timeout_seconds=10 ** 9), 'timeout_seconds'),
            (b'{"schema": "agent-handoff/verification-manifest", "version": 1, "checks": [{"id": "u", '
             b'"argv": ["x"], "timeout_seconds": NaN}]}', 'finite'),
            (self.valid(expect_exit_code='0'), 'expect_exit_code'),
            (self.valid(id='has space'), 'id must match'),
            (manifest_data([self.valid()['checks'][0], self.valid()['checks'][0]]), 'repeats check ids'),
            (dict(self.valid(), exclude='reports/'), 'exclude must be a list'),
            (dict(self.valid(), exclude=['../x']), 'may not leave'),
            (dict(self.valid(), exclude=['.']), 'may not leave'),
            (dict(self.valid(), exclude=['a', 'a']), 'repeats an exclude'),
            (b' ' * (manifest.MAX_BYTES + 1), 'larger than'),
        ]
        for data, fragment in cases:
            with self.subTest(fragment=fragment, data=str(data)[:80]):
                self.rejects(data, fragment)


class TrustedManifestTests(GitWorkspace):
    def test_manifest_inside_an_agent_writable_root_is_refused(self):
        inside = self.workspace / 'manifest.json'
        inside.write_bytes(encode(manifest_data([self.check('unit', 'pass')])))
        writable = self.owner / 'shared'
        writable.mkdir()
        (writable / 'manifest.json').write_bytes(inside.read_bytes())
        for path, roots in ((inside, [self.workspace]), (writable / 'manifest.json', [self.workspace, writable])):
            with self.subTest(path=path.name), self.assertRaises(manifest.ManifestError) as caught:
                manifest.load_trusted(path, roots)
            self.assertIn('outside the workspace', str(caught.exception))
        self.assertEqual(self.ran(), [])

    def test_link_into_the_workspace_is_refused(self):
        target = self.workspace / 'manifest.json'
        target.write_bytes(encode(manifest_data([self.check('unit', 'pass')])))
        link = self.owner / 'linked.json'
        try:
            link.symlink_to(target)
        except OSError:
            self.skipTest('symbolic links are not permitted here')
        with self.assertRaises(manifest.ManifestError):
            manifest.load_trusted(link, [self.workspace])

    def test_missing_manifest_is_refused(self):
        with self.assertRaises(manifest.ManifestError):
            manifest.load_trusted(self.owner / 'absent.json', [self.workspace])

    def test_trusted_manifest_loads_without_running_checks(self):
        loaded = manifest.load_trusted(self.write_manifest([self.check('unit', 'pass')]), [self.workspace])
        self.assertEqual(loaded.checks[0].id, 'unit')
        self.assertEqual(self.ran(), [])


class ExecutorTests(GitWorkspace):
    def run_one(self, entry, **kwargs):
        loaded = manifest.parse(encode(manifest_data([entry])))
        return executor.run_check(loaded.checks[0], self.workspace, self.owner / 'logs', 0, **kwargs)

    def test_outcomes_are_distinct(self):
        passed = self.run_one(self.check('unit', 'pass'))
        self.assertEqual((passed.outcome, passed.exit_code), (executor.PASSED, 0))
        self.assertIn('all good', passed.diagnostics)
        self.assertEqual(Path(passed.executable), Path(sys.executable).resolve())
        failed = self.run_one(self.check('unit', 'fail'))
        self.assertEqual((failed.outcome, failed.exit_code), (executor.FAILED, 3))
        self.assertIn('AssertionError', (self.owner / 'logs' / failed.log).read_text())
        expected = self.run_one(self.check('unit', 'exit', '5', expect_exit_code=5))
        self.assertEqual(expected.outcome, executor.PASSED)
        missing = self.run_one({'id': 'unit', 'argv': ['no-such-check-program-x7'], 'timeout_seconds': 5})
        self.assertEqual((missing.outcome, missing.exit_code), (executor.MISSING_EXECUTABLE, None))
        bad_cwd = self.run_one(self.check('unit', 'pass', cwd='absent'))
        self.assertEqual(bad_cwd.outcome, executor.START_FAILED)
        self.assertEqual(self.ran(), ['pass', 'fail', 'exit'])

    def test_timeout_stops_the_check(self):
        started = time.monotonic()
        result = self.run_one(self.check('slow', 'sleep', timeout=1))
        self.assertEqual((result.outcome, result.exit_code), (executor.TIMED_OUT, None))
        self.assertLess(time.monotonic() - started, 20)

    def test_output_is_bounded(self):
        result = self.run_one(self.check('noisy', 'spam', timeout=20), output_limit=200000)
        self.assertEqual(result.outcome, executor.OUTPUT_LIMIT)
        self.assertLessEqual((self.owner / 'logs' / result.log).stat().st_size, 200000)
        self.assertLessEqual(len(result.diagnostics), executor.DIAGNOSTIC_BYTES)

    def test_cancellation_stops_only_the_owned_check(self):
        original = subprocess.Popen.wait
        calls = []

        def interrupted(process, timeout=None):
            calls.append(timeout)
            if len(calls) == 2:
                raise KeyboardInterrupt
            return original(process, timeout=timeout)

        with mock.patch.object(subprocess.Popen, 'wait', interrupted):
            result = self.run_one(self.check('slow', 'sleep', timeout=30), poll=0.2)
        self.assertEqual((result.outcome, result.exit_code), (executor.CANCELLED, None))
        self.assertLess(result.duration_seconds, 20)

    @unittest.skipUnless(os.name == 'nt', 'cmd.exe batch files are Windows-only')
    def test_batch_file_metacharacters_are_refused(self):
        (self.workspace / 'tool.cmd').write_text('@exit /b 0\r\n')
        result = self.run_one({'id': 'unit', 'argv': ['./tool.cmd', 'a&calc'], 'timeout_seconds': 5})
        self.assertEqual(result.outcome, executor.START_FAILED)


    @unittest.skipUnless(os.name == 'nt', 'PATHEXT lookup is Windows-only')
    def test_windows_prefers_pathext_programs_over_extensionless_scripts(self):
        tools = self.owner / 'tools'
        tools.mkdir()
        (tools / 'npm').write_text('#!/bin/sh\n')  # Node.js ships this shell script beside npm.cmd.
        (tools / 'npm.cmd').write_text('@exit /b 0\r\n')
        self.assertEqual(executor.resolve_executable(str(tools / 'npm'), self.workspace), (tools / 'npm.cmd').resolve())
        result = self.run_one({'id': 'unit', 'argv': [str(tools / 'npm'), 'test'], 'timeout_seconds': 10})
        self.assertEqual(result.outcome, executor.PASSED, result.diagnostics)

    @unittest.skipIf(os.name == 'nt', 'process groups and signals are POSIX-only')
    def test_descendants_ignoring_sigterm_are_killed(self):
        pid_file = self.owner / 'child.pid'
        child = ('import os, signal, sys, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
                 'open(sys.argv[1], "w").write(str(os.getpid()))\ntime.sleep(60)\n')
        leader = subprocess.Popen([sys.executable, '-c', 'import subprocess, sys, time\n'
                                   'subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2]])\ntime.sleep(60)',
                                   child, str(pid_file)], **common_processes.new_process_group())
        deadline = time.monotonic() + 10
        while not (pid_file.exists() and pid_file.read_text()) and time.monotonic() < deadline:
            time.sleep(0.05)
        pid = int(pid_file.read_text())
        common_processes.terminate_tree(leader)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            os.kill(pid, 9)
            self.fail('a descendant ignoring SIGTERM survived terminate_tree')


class FingerprintTests(GitWorkspace):
    def compute(self, digest='sha256:m', exclude=()):
        return fingerprint.compute(self.workspace, digest, exclude)

    def test_tree_states_are_detected_reproducibly(self):
        (self.workspace / '.gitignore').write_text('build/\n')
        (self.workspace / 'app.txt').write_text('one')
        unborn = self.compute()
        self.assertEqual(unborn.head, 'unborn')
        self.git('add', '.')
        self.git('commit', '-q', '-m', 'init')
        clean = self.compute()
        self.assertEqual(clean, self.compute())
        self.assertNotEqual(clean.head, 'unborn')
        (self.workspace / 'build').mkdir()
        (self.workspace / 'build' / 'out.bin').write_text('ignored output')
        self.assertEqual(self.compute(), clean)
        (self.workspace / 'app.txt').write_text('two')
        dirty = self.compute()
        self.assertNotEqual(dirty, clean)
        self.assertEqual(fingerprint.differences(clean, dirty), ['app.txt'])
        self.git('add', 'app.txt')
        staged = self.compute()
        self.assertNotEqual(staged, dirty)
        self.assertIn('index', fingerprint.differences(dirty, staged))
        (self.workspace / 'new.txt').write_text('a')
        untracked = self.compute()
        (self.workspace / 'new.txt').write_text('b')
        self.assertNotEqual(self.compute(), untracked)
        self.assertNotEqual(self.compute('sha256:other'), self.compute())
        self.assertNotEqual(self.compute(exclude=('report.xml',)), self.compute())
        (self.workspace / 'new.txt').unlink()
        self.assertEqual(self.compute(), staged)

    def test_declared_exclusions_are_not_inputs(self):
        (self.workspace / 'app.txt').write_text('one')
        exclude = ('coverage.xml', 'reports/')
        before = self.compute(exclude=exclude)
        (self.workspace / 'coverage.xml').write_text('<generated/>')
        (self.workspace / 'reports').mkdir()
        (self.workspace / 'reports' / 'log.txt').write_text('generated')
        self.assertEqual(self.compute(exclude=exclude), before)
        (self.workspace / 'coverage.xml.bak').write_text('not excluded')
        self.assertNotEqual(self.compute(exclude=exclude), before)

    def test_directory_patterns_and_literal_task_paths(self):
        (self.workspace / 'tasks').mkdir()
        task = self.workspace / 'tasks' / '[wip] fix.md'
        task.write_text('status: review')
        (self.workspace / 'tasks' / 'w fix.md').write_text('source')
        loaded = manifest.parse(encode(manifest_data([self.check('unit', 'pass')], exclude=['packages/*/dist/'])))
        exclude = gate.exclusions(loaded, self.workspace, task)
        before = self.compute(exclude=exclude)
        task.write_text('status: blocked')
        (self.workspace / 'packages' / 'web' / 'dist').mkdir(parents=True)
        (self.workspace / 'packages' / 'web' / 'dist' / 'app.js').write_text('generated')
        self.assertEqual(self.compute(exclude=exclude), before)
        (self.workspace / 'tasks' / 'w fix.md').write_text('edited source')
        self.assertEqual(fingerprint.differences(before, self.compute(exclude=exclude)), ['tasks/w fix.md'])

    def test_git_cannot_hide_edits(self):
        (self.workspace / 'app.txt').write_text('one')
        self.git('add', '.')
        self.git('commit', '-q', '-m', 'init')
        clean = self.compute()
        self.git('update-index', '--assume-unchanged', 'app.txt')
        with self.assertRaises(fingerprint.FingerprintError):
            self.compute()
        self.git('update-index', '--no-assume-unchanged', 'app.txt')
        self.git('update-index', '--skip-worktree', 'app.txt')
        with self.assertRaises(fingerprint.FingerprintError):
            self.compute()
        self.git('update-index', '--no-skip-worktree', 'app.txt')
        self.assertEqual(self.compute(), clean)
        exclude = self.workspace / '.git' / 'info' / 'exclude'
        exclude.parent.mkdir(exist_ok=True)
        exclude.write_text('secret-input.txt\n')
        self.assertNotEqual(self.compute(), clean)

    def test_repository_mismatch_and_non_git_workspace(self):
        (self.workspace / 'app.txt').write_text('one')
        other = self.owner / 'other'
        other.mkdir()
        subprocess.run(['git', 'init', '-q', str(other)], check=True, capture_output=True)
        (other / 'app.txt').write_text('one')
        here, there = self.compute(), fingerprint.compute(other, 'sha256:m', ())
        self.assertNotEqual(here.repository, there.repository)
        self.assertNotEqual(here, there)
        with self.assertRaises(fingerprint.FingerprintError):
            fingerprint.compute(self.owner, 'sha256:m', ())


class EvidenceTests(GitWorkspace):
    def setUp(self):
        super().setUp()
        (self.workspace / 'app.txt').write_text('one')
        (self.workspace / 'task.md').write_text('---\nstatus: review\nprovider: claude\n---\n')
        self.path = self.write_manifest([self.check('unit', 'pass')])
        self.trusted = manifest.load_trusted(self.path, [self.workspace])
        self.run_dir = self.owner / 'runs' / 'run1'
        self.run_dir.mkdir(parents=True)

    def verify(self):
        return gate.verify(self.workspace, 'task.md', self.path, [self.workspace], self.trusted.digest,
                           self.run_dir, log=lambda message: None, task_file=self.workspace / 'task.md')

    def evidence(self):
        return self.run_dir / gate.EVIDENCE_DIRECTORY / report.FILE_NAME

    def recheck(self):
        return gate.check_evidence(self.workspace, 'task.md', self.trusted, self.evidence(),
                                   task_file=self.workspace / 'task.md')[1]

    def test_pass_is_traceable_and_an_edit_after_checks_invalidates_it(self):
        record = self.verify()
        self.assertEqual(record['result'], report.RESULT_PASSED, record['reason'])
        stored = report.load(self.evidence())
        self.assertEqual(stored['manifest']['digest'], self.trusted.digest)
        self.assertEqual(stored['fingerprint_before'], stored['fingerprint_after'])
        self.assertEqual(stored['checks'][0]['outcome'], executor.PASSED)
        self.assertIsNone(self.recheck())
        task = self.workspace / 'task.md'
        task.write_text(task.read_text().replace('review', 'blocked'))  # The runner's own task write.
        self.assertIsNone(self.recheck())
        (self.workspace / 'app.txt').write_text('edited after checks')
        self.assertEqual(self.recheck(), 'workspace changed after checks')

    def test_missing_corrupt_and_tampered_evidence_cannot_pass(self):
        self.assertIn('missing', self.recheck())
        self.verify()
        text = self.evidence().read_text()
        self.evidence().write_text(text[:len(text) // 2])  # An interrupted non-atomic write.
        self.assertIn('corrupt', self.recheck())
        record = json.loads(text)
        record['checks'][0]['duration_seconds'] = 123.456
        self.evidence().write_text(json.dumps(record))
        self.assertIn('modified', self.recheck())

    def test_rewritten_pass_with_failing_outcome_is_recomputed(self):
        self.verify()
        record = report.load(self.evidence())
        record['checks'][0]['outcome'] = executor.FAILED
        report.write(self.evidence(), record)  # A consistent digest does not make the record a pass.
        self.assertEqual(self.recheck(), 'check unit failed')

    def test_failed_check_and_change_during_checks_are_failures(self):
        self.path.write_bytes(encode(manifest_data([self.check('unit', 'fail')])))
        self.trusted = manifest.load_trusted(self.path, [self.workspace])
        record = self.verify()
        self.assertEqual(record['result'], report.RESULT_FAILED)
        self.assertIn('check unit failed', self.recheck())
        self.path.write_bytes(encode(manifest_data([self.check('unit', 'touch', 'app.txt')])))
        self.trusted = manifest.load_trusted(self.path, [self.workspace])
        record = self.verify()
        self.assertEqual(record['result'], report.RESULT_FAILED)
        self.assertEqual(record['changed_during_checks'], ['app.txt'])
        self.assertEqual(record['reason'], 'workspace changed during checks')

    def test_other_manifest_or_task_is_refused(self):
        self.verify()
        other = manifest.parse(encode(manifest_data([self.check('unit', 'pass', timeout=31)])))
        self.assertIn('different manifest', gate.check_evidence(self.workspace, 'task.md', other,
                                                                self.evidence())[1])
        self.assertIn('another task', gate.check_evidence(self.workspace, 'other.md', self.trusted,
                                                          self.evidence())[1])

    def test_failed_read_back_is_stored_as_a_failure(self):
        with mock.patch.object(gate.report, 'validate', return_value='workspace changed after checks'):
            record = self.verify()
        self.assertEqual(record['result'], report.RESULT_FAILED)
        stored = report.load(self.evidence())
        self.assertEqual((stored['result'], stored['reason']), (report.RESULT_FAILED, 'workspace changed after checks'))
        self.assertIn('checks did not pass', self.recheck())

    def test_summary_redacts_absolute_paths(self):
        for reason in ('manifest unavailable: not found: D:\\owner\\checks.json', 'error at /opt/owner/checks.json'):
            shared = report.summary({'reason': reason, 'checks': []})
            self.assertNotIn('owner', shared['reason'])

    def test_summary_is_shareable(self):
        self.path.write_bytes(encode(manifest_data([self.check('unit', 'fail')])))
        self.trusted = manifest.load_trusted(self.path, [self.workspace])
        shared = json.dumps(report.summary(self.verify(), [self.workspace, self.owner]))
        self.assertNotIn('AssertionError', shared)
        self.assertNotIn(str(self.owner), shared)
        self.assertNotIn(str(self.workspace), shared)
        self.assertIn('"outcome": "failed"', shared)


class RunnerGateTests(unittest.TestCase):
    """The review gate through the real runner entry point with fake providers and fake checks."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='gate work & ')
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.workspace, self.owner = root / 'work', root / 'owner'
        self.workspace.mkdir()
        self.owner.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.workspace)], check=True, capture_output=True)
        (self.workspace / 'task.md').write_text(
            '---\nstatus: in_progress\nprovider: claude\n---\n\n# Task\n\nKeep this handoff.\n')
        (self.workspace / 'app.txt').write_text('implementation')
        for provider in ('claude', 'codex'):
            (self.workspace / (provider + '.py')).write_text(runner_fixture.FAKE_CLI)
        (self.owner / 'check.py').write_text(CHECK)
        self.marker = self.owner / 'checks-ran.txt'
        self.manifest = self.owner / 'manifest.json'
        self.env = os.environ.copy()
        for name in providers.REFUSED_ENV_FLAGS + providers.REFUSED_ENV_VALUES:
            self.env.pop(name, None)
        self.env.pop(quota.THRESHOLD_ENV, None)
        self.env.update({'PYTHONIOENCODING': 'utf-8', 'PYTHONDONTWRITEBYTECODE': '1',
                         'CODEX_HOME': str(self.workspace / 'codex-home')})
        initialized = self.invoke('--init')
        self.assertEqual(initialized.returncode, 0, initialized.stderr)

    def invoke(self, *args, verify=False):
        command = [sys.executable, str(Path(run_task.__file__).resolve()), '--workspace', str(self.workspace),
                   '--claude-cli', str(self.workspace / 'claude.py'), '--codex-cli', str(self.workspace / 'codex.py')]
        if verify:
            command += ['--verify-manifest', str(self.manifest)]
        return subprocess.run(command + list(args), env=self.env, capture_output=True, text=True, encoding='utf-8',
                              timeout=90)

    def checks(self, *entries):
        checks = [{'id': check_id, 'argv': [sys.executable, str(self.owner / 'check.py'), action, str(self.marker)]
                   + list(args), 'timeout_seconds': 30} for check_id, action, *args in entries]
        self.manifest.write_bytes(encode(manifest_data(checks)))

    def scenario(self, claude='success', codex='success'):
        data = {'claude': claude if isinstance(claude, dict) else {'mode': claude},
                'codex': codex if isinstance(codex, dict) else {'mode': codex}}
        (self.workspace / 'scenario.json').write_text(json.dumps(data))

    def fields(self):
        return state.frontmatter(self.workspace / 'task.md')[2]

    def calls(self):
        path = self.workspace / 'calls.txt'
        return path.read_text().splitlines() if path.exists() else []

    def ran(self):
        return self.marker.read_text().splitlines() if self.marker.exists() else []

    def shared(self):
        return (self.workspace / 'docs/HANDOFF.md').read_text()

    def test_passing_checks_keep_the_verified_review(self):
        self.checks(('unit', 'pass'), ('lint', 'pass'))
        self.scenario()
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields(), {'status': 'review', 'provider': 'claude'})
        self.assertEqual(self.ran(), ['pass', 'pass'])
        self.assertIn('"status": "review_verified"', self.shared())
        self.assertNotIn(str(self.owner), self.shared())
        checked = self.invoke('--task', 'task.md', '--check-evidence', verify=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn('"result": "passed"', checked.stdout)
        self.assertEqual(self.ran(), ['pass', 'pass'])  # Checking evidence runs no command.
        (self.workspace / 'app.txt').write_text('edited after review')
        stale = self.invoke('--task', 'task.md', '--check-evidence', verify=True)
        self.assertEqual(stale.returncode, 1)
        self.assertIn('workspace changed after checks', stale.stderr)

    def test_agent_claiming_success_with_failing_checks_is_rejected(self):
        self.checks(('unit', 'fail'))
        self.scenario(claude={'mode': 'success', 'write_files': {'notes.txt': 'All tests pass.'}})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])  # A verification failure never switches providers.
        self.assertEqual(self.fields(), {'status': 'blocked', 'provider': 'claude'})
        self.assertIn('"status": "verification_failed"', self.shared())
        self.assertIn('check unit failed', result.stderr)
        self.assertEqual(self.invoke('--task', 'task.md', '--check-evidence', verify=True).returncode, 1)

    def test_missing_executable_and_timeout_block_review(self):
        self.manifest.write_bytes(encode(manifest_data([
            {'id': 'missing', 'argv': ['no-such-check-program-x7'], 'timeout_seconds': 5},
            {'id': 'slow', 'argv': [sys.executable, str(self.owner / 'check.py'), 'sleep', str(self.marker)],
             'timeout_seconds': 1}])))
        self.scenario()
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.fields()['status'], 'blocked')
        shared = self.shared()
        self.assertIn('"outcome": "missing_executable"', shared)
        self.assertIn('"outcome": "timed_out"', shared)

    def test_agent_editing_the_manifest_is_detected(self):
        self.checks(('unit', 'fail'))
        lenient = json.dumps(manifest_data([{'id': 'unit', 'argv': [sys.executable, '-c', 'pass'],
                                             'timeout_seconds': 30}]))
        self.scenario(claude={'mode': 'success', 'write_files': {str(self.manifest): lenient}})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertIn('manifest changed during the run', result.stderr)
        self.assertEqual(self.ran(), [])

    def test_tree_changed_during_checks_is_rejected(self):
        self.checks(('unit', 'touch', 'app.txt'))
        self.scenario()
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertIn('workspace changed during checks', result.stderr)
        self.assertIn('"app.txt"', self.shared())

    def test_other_spellings_of_completion_cannot_skip_checks(self):
        self.checks(('unit', 'fail'))
        self.scenario(claude={'mode': 'success', 'set_status': 'Done'})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertEqual(self.ran(), ['fail'])
        self.checks(('unit', 'pass'))
        (self.workspace / 'task.md').write_text(
            (self.workspace / 'task.md').read_text().replace('status: blocked', 'status: in_progress'))
        self.scenario(claude={'mode': 'success', 'set_status': 'Ready-For-Review'})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields()['status'], 'review')

    def test_write_dir_requires_an_explicit_verify_root(self):
        self.checks(('unit', 'pass'))
        self.scenario()
        app = self.workspace.parent / 'app'
        app.mkdir()
        result = self.invoke('--task', 'task.md', '--write-dir', str(app), verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('--verify-root', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_approval_gate_runs_no_checks(self):
        self.checks(('unit', 'pass'))
        self.scenario(claude={'mode': 'success', 'set_status': 'waiting_for_approval'})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields()['status'], 'waiting_for_approval')
        self.assertEqual(self.ran(), [])

    def test_review_with_a_quota_failure_is_not_verified_or_switched(self):
        self.checks(('unit', 'pass'))
        self.scenario(claude={'mode': 'quota', 'set_status': 'review'})
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertIn('"status": "review_unverified"', self.shared())
        self.assertEqual(self.ran(), [])

    def test_review_before_a_provider_timeout_is_not_verified(self):
        self.checks(('unit', 'pass'))
        self.scenario(claude={'mode': 'timeout', 'set_status': 'review'})
        result = self.invoke('--task', 'task.md', '--timeout', '2', verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertIn('"status": "review_unverified"', self.shared())
        self.assertEqual(self.ran(), [])

    def test_quota_fallback_then_review_is_verified_once(self):
        self.checks(('unit', 'pass'))
        self.scenario(claude='quota')
        result = self.invoke('--task', 'task.md', verify=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.fields(), {'status': 'review', 'provider': 'codex'})
        self.assertEqual(self.ran(), ['pass'])

    def test_untrusted_or_malformed_manifest_starts_no_model(self):
        self.scenario()
        inside = self.workspace / 'manifest.json'
        inside.write_bytes(encode(manifest_data([{'id': 'unit', 'argv': ['x'], 'timeout_seconds': 1}])))
        self.manifest.write_text('{"schema": "agent-handoff/verification-manifest", "version": 1, "checks": [}')
        for path in (inside, self.manifest):
            with self.subTest(path=path.name):
                command = ['--task', 'task.md', '--verify-manifest', str(path)]
                result = self.invoke(*command)
                self.assertEqual(result.returncode, 1)
                self.assertIn('manifest', result.stderr.lower())
                self.assertEqual(self.invoke(*(command + ['--dry-run'])).returncode, 1)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.fields()['status'], 'in_progress')

    def test_write_dir_cannot_hold_the_manifest(self):
        self.checks(('unit', 'pass'))
        self.scenario()
        result = self.invoke('--task', 'task.md', '--write-dir', str(self.owner), verify=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('outside the workspace', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_checks_can_run_in_a_separate_code_repository(self):
        app = self.workspace.parent / 'app repo'
        app.mkdir()
        subprocess.run(['git', 'init', '-q', str(app)], check=True, capture_output=True)
        (app / 'app.ts').write_text('export const ready = true;\n')
        self.checks(('unit', 'exists', 'app.ts'))
        self.scenario()
        located = ('--task', 'task.md', '--write-dir', str(app), '--verify-root', str(app))
        result = self.invoke(*located, verify=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields()['status'], 'review')
        self.assertEqual(self.ran(), ['exists'])
        (self.workspace / 'notes.txt').write_text('task-repository edits are not code inputs here')
        self.assertEqual(self.invoke(*(located + ('--check-evidence',)), verify=True).returncode, 0)
        (app / 'app.ts').write_text('export const ready = false;\n')
        stale = self.invoke(*(located + ('--check-evidence',)), verify=True)
        self.assertEqual(stale.returncode, 1)
        self.assertIn('workspace changed after checks', stale.stderr)

    def test_verify_root_must_be_an_agent_working_directory(self):
        self.checks(('unit', 'pass'))
        self.scenario()
        other = self.workspace.parent / 'elsewhere'
        other.mkdir()
        refused = self.invoke('--task', 'task.md', '--verify-root', str(other), verify=True)
        self.assertEqual(refused.returncode, 1)
        self.assertIn('--verify-root must be', refused.stderr)
        alone = self.invoke('--task', 'task.md', '--verify-root', str(self.workspace))
        self.assertEqual(alone.returncode, 1)
        self.assertIn('requires --verify-manifest', alone.stderr)
        self.assertEqual(self.calls(), [])

    def test_without_a_manifest_review_is_unchanged_and_unverified(self):
        self.scenario()
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields()['status'], 'review')
        self.assertIn('"status": "review"', self.shared())
        self.assertNotIn('"verification"', self.shared())


if __name__ == '__main__':
    unittest.main()
