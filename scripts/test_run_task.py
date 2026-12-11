"""Subprocess tests; no model, account, API key or network is used."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True  # No run_task cache; also run with `python -B` (see SKILL.md).
import run_task  # noqa: E402
from agent_handoff import events, processes, providers, quota, state  # noqa: E402
from runtime_common import files, processes as common_processes  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / 'fixtures'
# Recorded 2026-12-10: Claude Code 2.1.341 stream-json and a Codex 0.130.0 rollout file.
CLAUDE_STREAM = FIXTURES / 'claude-stream.jsonl'
CODEX_ROLLOUT = FIXTURES / 'codex-rollout.jsonl'
BEFORE_RESETS = 1796940000  # Earlier than every resets_at in the fixtures.
LATER = int(time.time()) + 3600


def claude_usage(five_hour, seven_day, reset=None):
    reset = reset or LATER
    return {'type': 'rate_limit_event', 'rate_limit_info': {'status': 'allowed', 'unifiedWindows': {
        'five_hour': {'utilization': five_hour, 'resetsAt': reset, 'status': 'allowed'},
        'seven_day': {'utilization': seven_day, 'resetsAt': reset, 'status': 'allowed'}}}}


def codex_usage(primary, secondary, reset=None):
    reset = reset or LATER
    return {'type': 'event_msg', 'payload': {'type': 'token_count', 'info': None, 'rate_limits': {
        'primary': {'used_percent': primary, 'window_minutes': 300, 'resets_at': reset},
        'secondary': {'used_percent': secondary, 'window_minutes': 10080, 'resets_at': reset},
        'credits': {'has_credits': False}}}}


FAKE_CLI = r'''
import json
import os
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
for event in case.get('usage', []):
    print(json.dumps(event), flush=True)
if 'rollout' in case:
    day = Path(os.environ['CODEX_HOME'], 'sessions', '2026', '12', '10')
    day.mkdir(parents=True, exist_ok=True)
    (day / 'rollout-run.jsonl').write_text(''.join(json.dumps(event) + '\n' for event in case['rollout']))
if case.get('await_stop'):
    # Behave like an agent: finish the step, checkpoint, set waiting_for_quota and end the session.
    deadline = time.time() + 10
    while time.time() < deadline and not list(Path('docs/.agent-runs').glob('*/quota-threshold.txt')):
        time.sleep(0.05)
    # A configured failure still fails after acknowledging the stop request.
    if list(Path('docs/.agent-runs').glob('*/quota-threshold.txt')) and mode != 'failure':
        task = Path('task.md')
        task.write_text(task.read_text().replace('status: in_progress', 'status: waiting_for_quota'))
        print(json.dumps({'type': 'result', 'is_error': False, 'subtype': 'success'}
                         if provider == 'claude' else {'type': 'turn.completed'}))
        sys.exit(0)
for name, text in case.get('write_files', {}).items():
    Path(name).write_text(text)  # An agent editing code or a file it should not touch.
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
        for name in providers.REFUSED_ENV_FLAGS + providers.REFUSED_ENV_VALUES:
            self.env.pop(name, None)
        self.env['PYTHONIOENCODING'] = 'utf-8'
        self.env['PYTHONDONTWRITEBYTECODE'] = '1'  # Child interpreters do not inherit the parent's -B.
        # Never read the real account's Codex usage in tests.
        self.env['CODEX_HOME'] = str(self.workspace / 'codex-home')
        self.env.pop(quota.THRESHOLD_ENV, None)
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
        return state.frontmatter(self.workspace / 'task.md')[2]

    def calls(self):
        path = self.workspace / 'calls.txt'
        return path.read_text().splitlines() if path.exists() else []

    def classify(self, records, stderr='', returncode=1):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(''.join(json.dumps(event) + '\n' for event in records), encoding='utf-8')
        err.write_text(stderr, encoding='utf-8')
        return events.terminal_outcome(out, err, returncode)

    def test_copied_skill_initializes_and_runs_by_absolute_path_from_another_directory(self):
        self.scenario(claude='quota')
        with tempfile.TemporaryDirectory(prefix='handoff distribution ') as temporary:
            distribution = Path(temporary)
            copied = distribution / 'skill with spaces'
            shutil.copytree(Path(run_task.__file__).resolve().parents[1], copied,
                            ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
            command = [sys.executable, '-B', str(copied / 'scripts/run_task.py'),
                       '--workspace', str(self.workspace), '--handoff', 'docs/copied-HANDOFF.md',
                       '--claude-cli', str(self.workspace / 'claude.py'),
                       '--codex-cli', str(self.workspace / 'codex.py')]
            initialized = subprocess.run(command + ['--init'], cwd=distribution, env=self.env,
                                         capture_output=True, text=True, timeout=30)
            self.assertEqual(initialized.returncode, 0, initialized.stderr)
            self.assertEqual((self.workspace / 'docs/copied-HANDOFF.md').read_text(),
                             (copied / 'assets/HANDOFF.md').read_text())
            result = subprocess.run(command + ['--task', 'task.md'], cwd=distribution, env=self.env,
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.calls(), ['claude', 'codex'])
            self.assertEqual(self.fields(), {'status': 'review', 'provider': 'codex'})
            self.assertIn('"status": "review"',
                          (self.workspace / 'docs/copied-HANDOFF.md').read_text())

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
        self.assertEqual(shared.count(state.START), 1)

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
        state.task_state(self.workspace / 'task.md', 'waiting_for_approval', 'claude')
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
        with state.runner_lock(self.workspace / 'docs/.agent-runs'):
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
        self.assertEqual(events.terminal_outcome(out, err, 0), 'success')

    def test_terminal_ordinary_error_clears_prior_quota_retry(self):
        out, err = self.workspace / 'out.jsonl', self.workspace / 'err.log'
        out.write_text(json.dumps({'type': 'error', 'code': 'rate_limit'}) + '\n' +
                       json.dumps({'type': 'turn.failed', 'error': {'code': 'server_error'}}) + '\n')
        err.write_text('')
        self.assertEqual(events.terminal_outcome(out, err, 1), 'failed')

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
        self.assertEqual(events.terminal_outcome(out, err, 1), 'failed')

    # Any status outside the resumable allowlist is a gate.
    def test_custom_gate_status_survives_quota_without_switch(self):
        for gate in ('needs_approval', 'parked', 'cancelled'):
            with self.subTest(gate=gate):
                state.task_state(self.workspace / 'task.md', 'in_progress', 'claude')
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
        state.task_state(self.workspace / 'task.md', 'frozen', 'claude')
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
        state.task_state(self.workspace / 'task.md', 'in_progress', 'claude')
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

        with mock.patch.object(common_processes.subprocess, 'run', hung_taskkill):
            with self.assertRaises(OSError):
                common_processes.terminate_tree(child)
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
        files.atomic_write(target, 'new\n')
        self.assertGreater(time.monotonic() - started, 0.1)
        self.assertEqual(target.read_text(), 'new\n')
        self.assertEqual([path.name for path in self.workspace.glob('.locked.md*')], [])

    def attempts(self):
        shared = (self.workspace / 'docs/HANDOFF.md').read_text()
        block = shared[shared.index(state.START):shared.index(state.END)]
        return json.loads(block[block.index('{'):block.rindex('}') + 1])['attempts']

    def write_rollout(self, *events):
        day = self.workspace / 'codex-home/sessions/2026/12/10'
        day.mkdir(parents=True, exist_ok=True)
        (day / 'rollout-earlier.jsonl').write_text(''.join(json.dumps(event) + '\n' for event in events))

    # Recorded samples: Claude utilization is a 0-1 fraction; Codex used_percent is 0-100.
    def test_recorded_claude_rate_limit_event_is_parsed(self):
        windows = quota.usage_from_lines(CLAUDE_STREAM.read_text().splitlines())
        self.assertEqual(windows, {'five_hour': {'used': 0.32, 'resets_at': 1796947200},
                                   'seven_day': {'used': 0.78, 'resets_at': 1797184800}})
        self.assertIsNone(quota.over_threshold(windows, 0.85, BEFORE_RESETS))
        self.assertIn('seven_day 78%', quota.over_threshold(windows, 0.75, BEFORE_RESETS))

    def test_recorded_codex_rollout_uses_latest_token_count(self):
        windows = quota.usage_from_lines(CODEX_ROLLOUT.read_text().splitlines())
        self.assertEqual(windows, {'five_hour': {'used': 0.99, 'resets_at': 1796945135},
                                   'seven_day': {'used': 0.04, 'resets_at': 1797533651}})
        self.assertIn('five_hour 99%', quota.over_threshold(windows, 0.85, BEFORE_RESETS))
        # After the reset time the window counts as unused.
        self.assertIsNone(quota.over_threshold(windows, 0.85, 1796945135))

    def test_codex_stdout_token_count_and_rejected_claude_window_are_parsed(self):
        stdout = {'type': 'token_count', 'rate_limits': {
            'primary': {'used_percent': 50.0, 'window_minutes': 300, 'resets_at': None}}}
        self.assertEqual(quota.usage_from_event(stdout), {'five_hour': {'used': 0.5, 'resets_at': None}})
        rejected = {'type': 'rate_limit_event', 'rate_limit_info': {
            'status': 'rejected', 'rateLimitType': 'five_hour', 'resetsAt': LATER}}
        self.assertEqual(quota.usage_from_event(rejected)['five_hour']['used'], 1.0)
        self.assertEqual(quota.usage_from_lines(['not json rate_limit', '[]']), {})

    def test_provider_order_prefers_weekly_headroom_and_skips_spent_windows(self):
        claude = quota.usage_from_lines(CLAUDE_STREAM.read_text().splitlines())
        codex = quota.usage_from_lines(CODEX_ROLLOUT.read_text().splitlines())
        after_codex_reset = 1796945135
        usage = {'claude': claude, 'codex': codex}
        self.assertEqual(quota.order_providers('claude', usage, 0.85, after_codex_reset), ['codex', 'claude'])
        # Codex's five-hour window is spent before its reset: Claude goes first despite less weekly headroom.
        self.assertEqual(quota.order_providers('claude', usage, 0.85, BEFORE_RESETS), ['claude', 'codex'])
        # Unknown weekly usage keeps the requested order.
        self.assertEqual(quota.order_providers('claude', {'claude': {}, 'codex': codex}, 0.85,
                                               after_codex_reset), ['claude', 'codex'])

    def test_provider_over_threshold_is_not_started(self):
        self.scenario(claude='quota')
        self.write_rollout(codex_usage(97.0, 10.0))
        result = self.invoke('--task', 'task.md', '--start', 'codex')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields(), {'status': 'waiting_for_quota', 'provider': 'claude'})
        self.assertIn('codex: skipped, five_hour 97% used', result.stdout)

    def test_weekly_headroom_chooses_first_provider(self):
        self.scenario()
        self.write_rollout(codex_usage(10.0, 20.0))
        (self.workspace / 'docs/.agent-runs').mkdir(parents=True, exist_ok=True)
        (self.workspace / 'docs/.agent-runs/usage.json').write_text(json.dumps({'claude': {'windows': {
            'seven_day': {'used': 0.7, 'resets_at': LATER}}}}))
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['codex'])

    def test_both_over_threshold_starts_no_model(self):
        self.scenario()
        self.write_rollout(codex_usage(20.0, 90.0))
        (self.workspace / 'docs/.agent-runs').mkdir(parents=True, exist_ok=True)
        (self.workspace / 'docs/.agent-runs/usage.json').write_text(json.dumps({'claude': {'windows': {
            'five_hour': {'used': 0.95, 'resets_at': LATER}}}}))
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.fields()['status'], 'waiting_for_quota')
        self.assertEqual([a['status'] for a in self.attempts()], ['skipped_quota_threshold'] * 2)

    def test_threshold_during_run_checkpoints_and_switches(self):
        self.scenario(claude={'usage': [claude_usage(0.40, 0.88)], 'await_stop': True})
        result = self.invoke('--task', 'task.md', '--usage-poll', '0.1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.fields(), {'status': 'review', 'provider': 'codex'})
        first = self.attempts()[0]
        self.assertEqual(first['status'], 'quota_threshold')
        self.assertIn('seven_day 88% used (threshold 85%)', first['reason'])
        self.assertIn('quota-threshold.txt', (self.workspace / 'claude.received.txt').read_text())
        saved = json.loads((self.workspace / 'docs/.agent-runs/usage.json').read_text())
        self.assertEqual(saved['claude']['windows']['seven_day']['used'], 0.88)

    def test_codex_rollout_threshold_during_run_switches(self):
        self.scenario(codex={'rollout': [codex_usage(86.0, 5.0)], 'await_stop': True})
        result = self.invoke('--task', 'task.md', '--start', 'codex', '--usage-poll', '0.1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['codex', 'claude'])
        self.assertEqual(self.attempts()[0]['status'], 'quota_threshold')

    def test_agent_ignoring_stop_request_is_stopped_after_grace(self):
        self.scenario(claude={'usage': [claude_usage(0.90, 0.10)], 'mode': 'timeout'})
        result = self.invoke('--task', 'task.md', '--usage-poll', '0.1', '--quota-grace', '0.3')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.attempts()[0]['status'], 'quota_threshold')

    def test_threshold_is_configurable_by_flag_and_environment(self):
        self.scenario(claude={'usage': [claude_usage(0.60, 0.10)], 'await_stop': True})
        self.env[quota.THRESHOLD_ENV] = '0.5'
        result = self.invoke('--task', 'task.md', '--usage-poll', '0.1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        for value in ('0', '1.5', 'many'):
            self.env[quota.THRESHOLD_ENV] = value
            self.assertEqual(self.invoke('--task', 'task.md').returncode, 2)
        self.assertEqual(self.invoke('--task', 'task.md', '--quota-threshold', '0').returncode, 2)

    def test_finished_work_after_threshold_keeps_review_gate(self):
        self.scenario(claude={'usage': [claude_usage(0.90, 0.10)]})
        result = self.invoke('--task', 'task.md', '--usage-poll', '5')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'review')

    def test_agent_set_waiting_for_quota_switches(self):
        self.scenario(claude={'mode': 'success', 'set_status': 'waiting_for_quota'})
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude', 'codex'])
        self.assertEqual(self.attempts()[0]['reason'], 'agent set waiting_for_quota')

    # QA 005 finding 1: a failing usage check never leaves the agent running.
    def test_failing_usage_check_stops_the_child(self):
        started = []
        real_popen = subprocess.Popen

        def capture(*args, **kwargs):
            started.append(real_popen(*args, **kwargs))
            return started[-1]

        def broken_watch():
            raise OSError('usage check failed')

        run = self.workspace / 'run'
        run.mkdir()
        command = [sys.executable, '-c', 'import time; time.sleep(30)']
        with mock.patch.object(processes.subprocess, 'Popen', capture):
            with self.assertRaises(OSError):
                processes.execute(command, '', self.workspace, run, 'claude', 30, broken_watch, poll=0.1)
        self.addCleanup(lambda: started[0].poll() is None and started[0].kill())
        self.assertIsNotNone(started[0].poll())

    # QA 005 finding 2: a damaged usage cache is ignored with a warning, also under --dry-run.
    def test_damaged_usage_cache_is_ignored(self):
        self.scenario()
        cache = self.workspace / 'docs/.agent-runs/usage.json'
        cache.parent.mkdir(parents=True, exist_ok=True)
        for content in ('not json', '[1, 2]', '{"claude": []}', '{"claude": {"windows": {"five_hour": "x"}}}',
                        '{"claude": {"windows": {"five_hour": {"used": "high"}}}}'):
            cache.write_text(content)
            dry = self.invoke('--task', 'task.md', '--dry-run')
            self.assertEqual(dry.returncode, 0, dry.stderr)
            self.assertIn('Ignoring unreadable usage cache', dry.stderr)
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude'])

    # QA 005 finding 3: usage seen only after a failed run does not relabel the failure.
    def test_failure_without_stop_request_keeps_real_outcome(self):
        self.scenario(claude={'usage': [claude_usage(0.95, 0.10)], 'mode': 'failure'})
        result = self.invoke('--task', 'task.md', '--usage-poll', '5')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertEqual(self.attempts()[0]['status'], 'failed')
        self.assertNotIn('reason', self.attempts()[0])

    # QA 007: a threshold stop request must not hide an ordinary terminal failure.
    def test_failure_after_stop_request_keeps_real_outcome(self):
        self.scenario(claude={'usage': [claude_usage(0.95, 0.10)],
                              'mode': 'failure', 'await_stop': True})
        result = self.invoke('--task', 'task.md', '--usage-poll', '0.05', '--quota-grace', '5')
        self.assertIn('asked the agent to checkpoint and stop', result.stdout)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertEqual(self.fields()['status'], 'blocked')
        self.assertEqual(self.attempts()[0]['status'], 'failed')

    # QA 005 finding 4: a cached window without a reset time cannot block a provider forever.
    def test_cached_window_without_reset_time_expires(self):
        self.scenario()
        cache = self.workspace / 'docs/.agent-runs/usage.json'
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps({'claude': {'windows': {'five_hour': {'used': 0.95, 'resets_at': None}}}}))
        result = self.invoke('--task', 'task.md')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ['claude'])
        self.assertNotIn('skipped', result.stdout)


if __name__ == '__main__':
    unittest.main()
