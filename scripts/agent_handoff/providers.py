"""Resolve provider CLIs, verify subscription authentication and build safe invocations."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

SAFE_CLAUDE_MODES = ('acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'plan')
DEFAULT_CLAUDE_MODE = 'acceptEdits'
REFUSED_ENV_FLAGS = ('CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY')
REFUSED_ENV_VALUES = ('OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
                      'ANTHROPIC_BASE_URL')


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
