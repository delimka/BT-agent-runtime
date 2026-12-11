"""Classify terminal provider events without treating transcript text as quota."""

import json
import re

CLAUDE_QUOTA_ERRORS = {'rate_limit'}
CODEX_QUOTA_CODE = re.compile(r'usage_limit_(?:reached|exceeded)$')
# Subscription quota phrasing, matched only against a terminal provider error, never transcripts.
# Generic "rate limit exceeded" is transient or third-party (for example, GitHub API).
APOSTROPHE = "(?:'|\u2019)?"
QUOTA_TEXT = re.compile(
    r'\byou' + APOSTROPHE + r've hit your (?:[\w-]+ ){0,3}limit'
    r'|\byou' + APOSTROPHE + r've reached your (?:[\w-]+ ){0,2}usage limit'
    r'|\b(?:5-hour|five-hour|session|daily|weekly|monthly|opus|sonnet|haiku|fable|usage)(?: [\w-]+)? limit '
    r'(?:reached|exceeded|hit)\b'
    r'|\byou' + APOSTROPHE + r're out of (?:extra )?usage\b'
    r'|\b(?:org|organization|workspace) is out of (?:usage|credits)\b', re.I)
NOT_QUOTA_TEXT = re.compile(r'not your usage limit', re.I)


def quota_text(text):
    text = str(text)
    return bool(QUOTA_TEXT.search(text)) and not NOT_QUOTA_TEXT.search(text)


def terminal_outcome(stdout, stderr, returncode):
    quota, successful, failed, structured = False, False, bool(returncode), False
    claude_quota = False
    for line in stdout.read_text(encoding='utf-8', errors='replace').splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'assistant':
            # Claude marks a failed API request with a structured error; a later normal turn clears it.
            claude_quota = event.get('error') in CLAUDE_QUOTA_ERRORS and not NOT_QUOTA_TEXT.search(
                json.dumps(event.get('message', ''), ensure_ascii=False))
            if claude_quota:
                structured = True
                quota, successful, failed = True, False, True
            else:
                quota = False
        elif kind == 'result':
            structured = True
            successful = not event.get('is_error', False) and event.get('subtype') == 'success'
            failed = not successful
            detail = str(event.get('result') or event.get('errors') or '')
            quota = failed and not NOT_QUOTA_TEXT.search(detail) and (claude_quota or quota_text(detail))
        elif kind == 'turn.completed':
            structured = True
            successful, failed, quota = True, False, False
        elif kind in ('turn.failed', 'error'):
            structured = True
            error = event.get('error', event)
            if not isinstance(error, dict):
                error = {'message': str(error)}
            code = str(error.get('code') or '')
            quota = bool(CODEX_QUOTA_CODE.search(code)) or quota_text(error.get('message', ''))
            successful, failed = False, True
    if successful and returncode == 0:
        return 'success'
    if returncode and not structured:
        # Without structured events, only the provider's final error line counts, not retry logs.
        lines = [line.strip() for line in stderr.read_text(encoding='utf-8', errors='replace').splitlines()]
        lines = [line for line in lines if line]
        quota = bool(lines) and quota_text(lines[-1])
    return 'quota' if quota and failed else 'failed'
