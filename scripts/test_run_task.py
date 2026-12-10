"""Subprocess tests; no model, account, API key or network is used."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True  # No run_task cache; also run with `python -B` (see SKILL.md).
import run_task  # noqa: E402


FAKE_CLI = r'''
import json
from pathlib import Path
import sys
import time

provider = Path(__file__).stem
case = json.loads(Path('scenario.json').read_text())[provider]
if sys.argv[1:2] == ['--help']:
    modes = case.get('modes', ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'])
    print('Options:\n  --permission-mode <mode>   Permission mode to use for the session\n'
          '                             (choices: ' + ', '.join('"' + m + '"' for m in modes) + ')')
    sys.exit(0)
if sys.argv[1:3] == ['auth', 'status']:
    print(json.dumps({'loggedIn': True, 'authMethod': case.get('auth', 'claude.ai')}))
    sys.exit(0)
if sys.argv[1:3] == ['login', 'status']:
    print('Logged in using ' + case.get('auth', 'ChatGPT'))
    sys.exit(0)
prompt = sys.stdin.read()
with Path('calls.txt').open('a') as calls:
    calls.write(provider + '\n')
Path(provider + '.received.txt').write_text(prompt)
Path(provider + '.argv.json').write_text(json.dumps(sys.argv[1:]))
mode = case.get('mode', 'success')
if 'set_status' in case:
    task = Path('task.md')
    task.write_text(task.read_text().replace('status: in_progress', 'status: ' + case['set_status']))
if case.get('remove_lock'):
    Path('docs/.agent-runs/runner.lock').unlink()
if mode == 'custom':
    for event in case.get('stdout', []):
        print(json.dumps(event))
    sys.stderr.write(case.get('stderr', ''))
    sys.exit(case.get('exit', 1))
if mode == 'timeout':
    time.sleep(20)
if mode in ('approval', 'approval_timeout'):
    task = Path('task.md')
    task.write_text(task.read_text().replace('status: in_progress', 'status: waiting_for_approval'))
if mode == 'approval_timeout':
    time.sleep(20)
if mode in ('quota', 'approval'):
    if provider == 'claude':
        print(json.dumps({'type': 'assistant', 'error': 'rate_limit'}))
        print(json.dumps({'type': 'result', 'is_error': True, 'subtype': 'error_during_execution',
                          'result': "You've hit your 5-hour limit"}))
    else:
        print(json.dumps({'type': 'turn.failed', 'error': {'code': 'usage_limit_reached'}}))
    sys.exit(1)
if mode == 'failure':
    print(json.dumps({'type': 'error', 'message': 'permission denied'}))
    sys.exit(1)
if mode == 'retry':
    print(json.dumps({'type': 'system', 'subtype': 'api_retry', 'error': 'rate_limit'}))
print(json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message',
                                                   'text': 'A test includes usage limit reached text.'}}))
task = Path('task.md')
task.write_text(task.read_text().replace('status: in_progress', 'status: review'))
if provider == 'claude':
    print(json.dumps({'type': 'result', 'is_error': False, 'subtype': 'success'}))
else:
    print(json.dumps({'type': 'turn.completed'}))
'''


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='handoff work & ')
        self.addCleanup(self.temporary.cleanup)
        self.workspace = Path(self.temporary.name)
        subprocess.run(['git', 'init', '-q', str(self.workspace)], check=True, capture_output=True)
        (self.workspace / 'task.md').write_text(
            '---\nstatus: in_progress\nprovider: claude\n---\n\n# Task\n\nKeep this handoff.\n')
        for provider in ('claude', 'codex'):
            (self.workspace / (provider + '.py')).write_text(FAKE_CLI)
        self.env = os.environ.copy()
        for name in run_task.REFUSED_ENV_FLAGS + run_task.REFUSED_ENV_VALUES:
            self.env.pop(name, None)
        self.env['PYTHONIOENCODING'] = 'utf-8'
        initialized = self.invoke('--init')
        self.assertEqual(initialized.returncode, 0, initialized.stderr)

    def invoke(self, *args):
        command = [sys.executable, str(Path(run_task.__file__).resolve()),
                   '--workspace', str(self.workspace), '--claude-cli', str(self.workspace / 'claude.py'),
                   '--codex-cli', str(self.workspace / 'codex.py')]
        return subprocess.run(command + list(args), env=self.env, capture_output=True,
                              text=True, encoding='utf-8', timeout=30)

    def scenario(self, claude='success', codex='success', **kwargs):
        data = {'claude': claude if isinstance(claude, dict) else {'mode': claude},
                'codex': codex if isinstance(codex, dict) else {'mode': codex}}
        data.update(kwargs)
        (self.workspace / 'scenario.json').write_text(json.dumps(data))

    def fields(self):
        return run_task.frontmatter(self.workspace / 'task.md')[2]

    def calls(self):
        path = self.workspace / 'calls.txt'
        return path.read_text().splitlines() if path.exists() else []

    def classify(self, events, stderr='', returncode=1):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(''.join(json.dumps(event) + '\n' for event in events), encoding='utf-8')
        err.write_text(stderr, encoding='utf-8')
        return run_task.terminal_outcome(out, err, returncode)

    def test_quota_switch_preserves_task_and_shared_context(self):
        self.scenario(claude='quota')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.fields(), {'status': 'review', 'provider': 'codex'})
        self.assertIn('Keep this handoff.', (self.workspace / 'task.md').read_text())
        self.assertIn('HANDOFF.md', (self.workspace / 'codex.received.txt').read_text())
        shared = (self.workspace / 'docs/HANDOFF.md').read_text()
        self.assertIn('"status": "review"', shared)
        self.assertEqual(shared.count(run_task.START), 1)

    def test_both_quotas_stop_without_loop(self):
        self.scenario(claude='quota', codex='quota')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.fields(), {'status': 'waiting_for_quota', 'provider': 'codex'})
        self.assertFalse((self.workspace / 'docs/.agent-runs/runner.lock').exists())

    def test_reverse_direction(self):
        self.scenario(codex='quota')
        result = self.invoke('--task', 'task.md', '--start', 'codex')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['codex', 'claude'])

    def test_permission_failure_does_not_change_provider(self):
        self.scenario(claude='failure')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')

    def test_approval_gate_survives_quota(self):
        self.scenario(claude='approval')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'waiting_for_approval')

    def test_retry_and_quoted_limits_do_not_trigger_fallback(self):
        self.scenario(claude='retry')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude'])

    def test_api_login_cannot_start_model(self):
        self.scenario(claude={'auth': 'api_key'})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), [])
        self.assertIn('subscription login', result.stderr)

    def test_api_environment_is_rejected_without_leaking_value(self):
        self.scenario()
        self.env['ANTHROPIC_API_KEY'] = 'test-secret-never-print'
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), [])
        self.assertNotIn('test-secret-never-print', result.stdout + result.stderr)

    def test_timeout_does_not_switch_and_releases_lock(self):
        self.scenario(claude='timeout')
        result = self.invoke('--task', 'task.md', '--timeout', '0.5')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertFalse((self.workspace / 'docs/.agent-runs/runner.lock').exists())

    def test_existing_gate_cannot_start_model(self):
        self.scenario()
        run_task.task_state(self.workspace / 'task.md', 'waiting_for_approval', 'claude')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), [])

    def test_task_cannot_escape_workspace(self):
        self.scenario()
        result = self.invoke('--task', '../outside.md')
        self.assertEqual(result.returncode, 1)
        self.assertIn('inside the workspace', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_initialization_preserves_narrative_and_ignores_state(self):
        shared = self.workspace / 'docs/HANDOFF.md'
        shared.write_text('Owner context must survive.\n')
        result = self.invoke('--init')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(shared.read_text(), 'Owner context must survive.\n')
        ignored = subprocess.run(['git', 'check-ignore', 'docs/HANDOFF.md', 'docs/.agent-runs/log'],
                                 cwd=self.workspace, capture_output=True, text=True, check=True)
        self.assertEqual(len(ignored.stdout.splitlines()), 2)

    def test_lock_blocks_second_writer(self):
        self.scenario()
        with run_task.runner_lock(self.workspace / 'docs/.agent-runs'):
            result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), [])

    def test_dry_run_changes_no_state(self):
        self.scenario()
        task = (self.workspace / 'task.md').read_bytes()
        shared = (self.workspace / 'docs/HANDOFF.md').read_bytes()
        result = self.invoke('--task', 'task.md', '--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(task, (self.workspace / 'task.md').read_bytes())
        self.assertEqual(shared, (self.workspace / 'docs/HANDOFF.md').read_bytes())
        self.assertEqual(self.calls(), [])

    def test_unignored_state_cannot_start_model(self):
        self.scenario()
        (self.workspace / '.gitignore').write_text('')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Git-ignored', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_local_settings_cannot_add_bypass_options(self):
        self.scenario()
        (self.workspace / 'docs/agent-runner.local.json').write_text(json.dumps({'dangerous': True}))
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Local settings support only', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_initialization_refuses_tracked_handoff(self):
        subprocess.run(['git', 'add', '-f', 'docs/HANDOFF.md'], cwd=self.workspace,
                       check=True, capture_output=True)
        result = self.invoke('--init')
        self.assertEqual(result.returncode, 1)
        self.assertIn('untracked private', result.stderr)

    def test_local_settings_select_clis_without_explicit_flags(self):
        self.scenario()
        (self.workspace / 'docs/agent-runner.local.json').write_text(json.dumps({
            'claude_cli': str(self.workspace / 'claude.py'),
            'codex_cli': str(self.workspace / 'codex.py'), 'claude_mode': 'auto'}))
        result = subprocess.run([sys.executable, str(Path(run_task.__file__).resolve()),
                                 '--workspace', str(self.workspace), '--task', 'task.md'],
                                env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude'])

    def test_terminal_success_clears_prior_retry_error(self):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(json.dumps({'type': 'error', 'code': 'rate_limit'}) + '\n' +
                       json.dumps({'type': 'turn.completed'}) + '\n')
        err.write_text('')
        self.assertEqual(run_task.terminal_outcome(out, err, 0), 'success')

    def test_terminal_ordinary_error_clears_prior_quota_retry(self):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(json.dumps({'type': 'error', 'code': 'rate_limit'}) + '\n' +
                       json.dumps({'type': 'turn.failed', 'error': {'code': 'server_error'}}) + '\n')
        err.write_text('')
        self.assertEqual(run_task.terminal_outcome(out, err, 1), 'failed')

    def test_timeout_preserves_new_approval_gate(self):
        self.scenario(claude='approval_timeout')
        result = self.invoke('--task', 'task.md', '--timeout', '0.5')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.fields()['status'], 'waiting_for_approval')
        self.assertEqual(self.calls(), ['claude'])

    def test_stale_stderr_limit_cannot_override_final_error(self):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(json.dumps({'type': 'turn.failed', 'error': {'code': 'server_error'}}))
        err.write_text('Rate limit exceeded earlier; retrying.\n')
        self.assertEqual(run_task.terminal_outcome(out, err, 1), 'failed')

    # Any status outside the resumable allowlist is a gate.
    def test_custom_gate_status_survives_quota_without_switch(self):
        for gate in ('needs_approval', 'parked', 'cancelled'):
            with self.subTest(gate=gate):
                run_task.task_state(self.workspace / 'task.md', 'in_progress', 'claude')
                (self.workspace / 'calls.txt').unlink(missing_ok=True)
                self.scenario(claude={'mode': 'quota', 'set_status': gate})
                result = self.invoke('--task', 'task.md')
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(self.calls(), ['claude'])
                self.assertEqual(self.fields(), {'status': gate, 'provider': 'claude'})
                self.assertIn('"status": "' + gate + '"', (self.workspace / 'docs/HANDOFF.md').read_text())

    def test_custom_gate_status_survives_ordinary_failure(self):
        self.scenario(claude={'mode': 'failure', 'set_status': 'awaiting_owner'})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'awaiting_owner')

    def test_custom_gate_status_survives_timeout(self):
        self.scenario(claude={'mode': 'timeout', 'set_status': 'parked'})
        result = self.invoke('--task', 'task.md', '--timeout', '1')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'parked')

    def test_existing_custom_gate_cannot_start_model(self):
        self.scenario()
        run_task.task_state(self.workspace / 'task.md', 'frozen', 'claude')
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertIn('stopping gate: frozen', result.stderr)
        self.assertEqual(self.calls(), [])

    # Structured Claude quota is not overridden by later result text; current phrasing is matched.
    def test_structured_claude_quota_survives_result_text_and_switches(self):
        self.scenario(claude={'mode': 'custom', 'stdout': [
            {'type': 'assistant', 'error': 'rate_limit', 'message': {'content': []}},
            {'type': 'result', 'is_error': True, 'subtype': 'success',
             'result': '5-hour limit reached ∙ resets 3pm'}]})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.classify([
            {'type': 'assistant', 'error': 'rate_limit'},
            {'type': 'result', 'is_error': True, 'subtype': 'success', 'result': 'API Error: unrelated'}]),
            'quota')

    def test_current_claude_quota_messages_are_quota(self):
        for text in ('5-hour limit reached ∙ resets 3pm', 'Weekly limit reached ∙ resets Mon 9am',
                     "You're out of extra usage ∙ resets 3pm", 'Your org is out of usage · add funds',
                     "You've hit your session limit", 'Claude AI usage limit reached|1765000000',
                     'You’ve hit your usage limit. Upgrade to Pro'):
            with self.subTest(text=text):
                self.assertEqual(self.classify([{'type': 'result', 'is_error': True, 'subtype': 'success',
                                                 'result': text}]), 'quota')

    def test_server_throttling_is_not_quota(self):
        message = 'Server is temporarily limiting requests (not your usage limit)'
        self.assertEqual(self.classify([
            {'type': 'assistant', 'error': 'rate_limit', 'message': {'content': [{'type': 'text', 'text': message}]}},
            {'type': 'result', 'is_error': True, 'subtype': 'success', 'result': message}]), 'failed')
        self.assertEqual(self.classify([
            {'type': 'assistant', 'error': 'rate_limit'},
            {'type': 'result', 'is_error': True, 'subtype': 'success', 'result': message}]), 'failed')

    # Transient retry logs and third-party rate limits are not provider quota.
    def test_codex_transient_rate_limit_in_stderr_does_not_switch(self):
        self.scenario(codex={'mode': 'custom', 'stderr': 'WARN rate limit exceeded; sleeping.\n', 'exit': 1})
        result = self.invoke('--task', 'task.md', '--start', 'codex')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['codex'])
        self.assertEqual(self.fields()['status'], 'blocked')

    def test_third_party_rate_limit_result_does_not_switch(self):
        self.scenario(claude={'mode': 'custom', 'stdout': [
            {'type': 'result', 'is_error': True, 'subtype': 'success', 'result': 'GitHub API rate limit exceeded'}]})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')

    def test_only_final_stderr_line_is_classified(self):
        self.assertEqual(self.classify([], "ERROR: You've hit your usage limit. Try again later.\n"), 'quota')
        self.assertEqual(self.classify([], "You've hit your usage limit\nERROR: build failed\n"), 'failed')

    def test_codex_text_quota_switches(self):
        self.scenario(codex={'mode': 'custom', 'stdout': [
            {'type': 'error', 'message': 'Reconnecting... 1/5'},
            {'type': 'turn.failed', 'error': {'message': 'You’ve hit your usage limit. Try again in 2 hours.'}}]})
        result = self.invoke('--task', 'task.md', '--start', 'codex')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['codex', 'claude'])

    # Explicit, supported, non-bypass Claude permission mode.
    def test_unconfigured_claude_mode_is_explicit_and_safe(self):
        self.scenario()
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        argv = json.loads((self.workspace / 'claude.argv.json').read_text())
        self.assertEqual(argv[argv.index('--permission-mode') + 1], 'acceptEdits')
        run_task.task_state(self.workspace / 'task.md', 'in_progress', 'claude')
        dry = self.invoke('--task', 'task.md', '--dry-run')
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn('"--permission-mode", "acceptEdits"', dry.stdout)

    def test_unsupported_default_mode_is_refused_before_model(self):
        self.scenario()
        for invocation in (('--task', 'task.md'), ('--task', 'task.md', '--dry-run'), ('--doctor',)):
            with self.subTest(invocation=invocation):
                result = self.invoke('--claude-mode', 'default', *invocation)
                self.assertEqual(result.returncode, 1)
                self.assertIn('does not list permission mode default', result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.fields()['status'], 'in_progress')

    def test_listed_default_mode_is_accepted(self):
        self.scenario(claude={'mode': 'success', 'modes': ['default', 'acceptEdits']})
        result = self.invoke('--claude-mode', 'default', '--task', 'task.md', '--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"--permission-mode", "default"', result.stdout)

    def test_bypass_mode_is_refused(self):
        self.scenario()
        (self.workspace / 'docs/agent-runner.local.json').write_text(json.dumps(
            {'claude_mode': 'bypassPermissions'}))
        for extra in ((), ('--dry-run',)):
            result = self.invoke('--task', 'task.md', *extra)
            self.assertEqual(result.returncode, 1)
            self.assertIn('bypass modes are refused', result.stderr)
        result = self.invoke('--claude-mode', 'bypassPermissions', '--task', 'task.md')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), [])

    # Gateway/token variables are refused without echoing values.
    def test_gateway_environment_is_rejected_without_leaking_value(self):
        self.scenario()
        for name in ('ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY'):
            with self.subTest(name=name):
                env = dict(self.env)
                self.env[name] = 'https://secret-gateway.invalid/never-print'
                try:
                    for extra in (('--task', 'task.md'), ('--doctor',)):
                        result = self.invoke(*extra)
                        self.assertEqual(result.returncode, 1)
                        self.assertIn(name, result.stderr)
                        self.assertNotIn('never-print', result.stdout + result.stderr)
                finally:
                    self.env = env
        self.assertEqual(self.calls(), [])

    # A lock removed during the run does not turn success into failure.
    def test_missing_lock_on_release_is_tolerated(self):
        self.scenario(claude={'mode': 'success', 'remove_lock': True})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fields()['status'], 'review')

    # A hung taskkill still kills the direct child.
    @unittest.skipUnless(os.name == 'nt', 'taskkill path is Windows-only')
    def test_taskkill_timeout_still_kills_direct_child(self):
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
                                 creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        self.addCleanup(lambda: child.poll() is None and child.kill())
        real_run = subprocess.run

        def hung_taskkill(command, *args, **kwargs):
            if command[0] == 'taskkill':
                raise subprocess.TimeoutExpired(command, kwargs.get('timeout'))
            return real_run(command, *args, **kwargs)

        with mock.patch.object(run_task.subprocess, 'run', hung_taskkill):
            with self.assertRaises(OSError):
                run_task.terminate_tree(child)
        self.assertIsNotNone(child.poll())

    # A briefly locked target (sync client, editor) is retried instead of failing.
    @unittest.skipUnless(os.name == 'nt', 'open files block replacement only on Windows')
    def test_atomic_write_retries_briefly_locked_target(self):
        target = self.workspace / 'locked.md'
        target.write_text('old\n')
        holder = target.open('r')
        release = threading.Timer(0.3, holder.close)
        release.start()
        self.addCleanup(release.cancel)
        started = time.monotonic()
        run_task.atomic_write(target, 'new\n')
        self.assertGreater(time.monotonic() - started, 0.1)
        self.assertEqual(target.read_text(), 'new\n')
        self.assertEqual([path.name for path in self.workspace.glob('.locked.md*')], [])


if __name__ == '__main__':
    unittest.main()
