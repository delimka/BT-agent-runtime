"""Observe provider usage, persist its cache and apply threshold and ordering policy."""

import json
import os
from pathlib import Path
import sys
import time

from runtime_common.files import atomic_write, now

DEFAULT_QUOTA_THRESHOLD = 0.85
THRESHOLD_ENV = 'AGENT_RUNNER_QUOTA_THRESHOLD'
DEFAULT_QUOTA_GRACE = 900
USAGE_POLL_SECONDS = 15
WEEKLY = 'seven_day'
WINDOW_NAMES = {300: 'five_hour', 10080: WEEKLY}
STOP_FILE = 'quota-threshold.txt'
_warned_usage = set()


def window_name(minutes):
    return WINDOW_NAMES.get(minutes, 'window_' + str(minutes) + 'm')


def number(value):
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def usage_from_event(event):
    """Return {window: {'used': 0-1 fraction, 'resets_at': epoch s or None}} from one provider event."""
    if not isinstance(event, dict):
        return {}
    windows = {}
    if event.get('type') == 'rate_limit_event':
        # Claude: rate_limit_info.unifiedWindows.<name>.{utilization (0-1), resetsAt, status}.
        info = event.get('rate_limit_info')
        info = info if isinstance(info, dict) else {}
        found = info.get('unifiedWindows')
        if not isinstance(found, dict) and info.get('rateLimitType'):
            found = {info['rateLimitType']: info}
        for name, window in (found or {}).items():
            if not isinstance(window, dict):
                continue
            used = number(window.get('utilization'))
            if window.get('status') == 'rejected':
                used = max(used or 0.0, 1.0)
            if used is not None:
                windows[str(name)] = {'used': used, 'resets_at': number(window.get('resetsAt'))}
        return windows
    # Codex: event_msg/token_count payload (rollout file) or the same payload on stdout.
    payload = event.get('payload') if event.get('type') == 'event_msg' else event
    if not isinstance(payload, dict) or payload.get('type') != 'token_count':
        return {}
    limits = payload.get('rate_limits')
    for window in (limits.values() if isinstance(limits, dict) else ()):
        if not isinstance(window, dict):
            continue
        used, minutes = number(window.get('used_percent')), number(window.get('window_minutes'))
        if used is not None and minutes is not None:
            windows[window_name(int(minutes))] = {'used': used / 100, 'resets_at': number(window.get('resets_at'))}
    return windows


def usage_from_lines(lines):
    """Latest value of every window reported in a JSONL stream."""
    windows = {}
    for line in lines:
        if 'rate_limit' not in line:
            continue
        try:
            windows.update(usage_from_event(json.loads(line)))
        except json.JSONDecodeError:
            continue
    return windows


def read_lines(path):
    try:
        return path.read_text(encoding='utf-8', errors='replace').splitlines()
    except OSError:
        return []


def codex_rollouts(since=None, limit=3):
    """Newest Codex rollout files; Codex records rate limits there on every token_count event."""
    root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
    found = []
    for day in sorted(root.glob('[0-9]*/[0-9]*/[0-9]*'), reverse=True)[:3]:
        for path in day.glob('rollout-*.jsonl'):
            try:
                modified = path.stat().st_mtime
            except OSError:
                continue
            if since is None or modified >= since:
                found.append((modified, path))
    return [path for _, path in sorted(found, reverse=True)[:limit]]


def observed_usage(provider, directory, stdout=None, since=None):
    """Latest known usage: the run's own stdout, Codex rollout files, then the runner's saved snapshot."""
    windows = {}
    cache = load_usage(directory).get(provider, {})
    # A cached window without a reset time can never expire, so only live reports may use one.
    windows.update({name: window for name, window in cache.get('windows', {}).items()
                    if window.get('resets_at') is not None})
    if provider == 'codex':
        for path in reversed(codex_rollouts(since)):
            windows.update(usage_from_lines(read_lines(path)))
    if stdout is not None:
        windows.update(usage_from_lines(read_lines(stdout)))
    return windows


def valid_window(window):
    return (isinstance(window, dict) and number(window.get('used')) is not None
            and (window.get('resets_at') is None or number(window.get('resets_at')) is not None))


def load_usage(directory):
    """The runner's usage cache; a damaged or wrong-shaped file counts as no cache."""
    path = directory / 'usage.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        data = None
    valid = isinstance(data, dict) and all(
        isinstance(entry, dict) and isinstance(entry.get('windows'), dict)
        and all(valid_window(window) for window in entry['windows'].values())
        for entry in data.values())
    if valid:
        return data
    if str(path) not in _warned_usage:
        _warned_usage.add(str(path))
        print('Ignoring unreadable usage cache: ' + str(path), file=sys.stderr, flush=True)
    return {}


def save_usage(directory, provider, windows):
    if not windows:
        return
    data = load_usage(directory)
    data[provider] = {'observed_utc': now(), 'windows': windows}
    atomic_write(directory / 'usage.json', json.dumps(data, indent=2) + '\n')


def current_used(window, clock=None):
    """A window whose reset time has passed counts as unused."""
    reset = window.get('resets_at')
    if reset is not None and reset <= (clock if clock is not None else time.time()):
        return 0.0
    return window.get('used', 0.0)


def over_threshold(windows, threshold, clock=None):
    """Describe the first window at or above the threshold, or return None."""
    for name, window in sorted(windows.items()):
        used = current_used(window, clock)
        if used >= threshold:
            return name + ' ' + format(used, '.0%') + ' used (threshold ' + format(threshold, '.0%') + ')'
    return None


def weekly_headroom(windows, clock=None):
    window = windows.get(WEEKLY)
    return None if window is None else 1.0 - current_used(window, clock)


def order_providers(start, usage, threshold, clock=None):
    """Providers to try: under-threshold first, more weekly headroom first when both are known."""
    providers = [start, 'codex' if start == 'claude' else 'claude']
    headroom = [weekly_headroom(usage[provider], clock) for provider in providers]
    if None not in headroom and headroom[1] > headroom[0]:
        providers.reverse()
    return sorted(providers, key=lambda provider: over_threshold(usage[provider], threshold, clock) is not None)
