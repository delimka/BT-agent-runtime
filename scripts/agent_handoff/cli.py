"""Run one approved file-backed task with bounded Claude/Codex quota fallback."""

import argparse
import os
from pathlib import Path
import subprocess
import sys

from .application import run
from .quota import DEFAULT_QUOTA_GRACE, DEFAULT_QUOTA_THRESHOLD, THRESHOLD_ENV, USAGE_POLL_SECONDS


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', type=Path, default=Path.cwd())
    parser.add_argument('--handoff', type=Path, default=Path('docs/HANDOFF.md'))
    parser.add_argument('--settings', type=Path, default=Path('docs/agent-runner.local.json'))
    parser.add_argument('--task', type=Path)
    parser.add_argument('--start', choices=('claude', 'codex'), default='claude')
    parser.add_argument('--claude-cli')
    parser.add_argument('--codex-cli')
    parser.add_argument('--claude-mode', help='Claude permission mode (default: acceptEdits; bypass is refused)')
    parser.add_argument('--write-dir', type=Path, action='append', default=[])
    parser.add_argument('--timeout', type=float, default=3600)
    parser.add_argument('--quota-threshold', type=float,
                        help='Used fraction (0-1] of any usage window at which work moves to the other provider '
                             '(default: $' + THRESHOLD_ENV + ' or ' + str(DEFAULT_QUOTA_THRESHOLD) + ')')
    parser.add_argument('--quota-grace', type=float, default=DEFAULT_QUOTA_GRACE,
                        help='Seconds the agent gets to finish its step after the threshold (default 900)')
    parser.add_argument('--usage-poll', type=float, default=USAGE_POLL_SECONDS,
                        help='Seconds between usage checks during a run (default 15)')
    parser.add_argument('--verify-manifest', type=Path,
                        help='Owner-controlled check manifest outside the workspace and every --write-dir; '
                             'a review request then stands only after these checks pass')
    parser.add_argument('--verify-root', type=Path,
                        help='Repository the checks run in and fingerprint: the workspace (default) or a --write-dir')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--init', action='store_true')
    mode.add_argument('--doctor', action='store_true')
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--check-evidence', action='store_true',
                      help='Check that the newest evidence for --task still matches the workspace')
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error('--timeout must be positive')
    if args.quota_threshold is None:
        try:
            args.quota_threshold = float(os.environ.get(THRESHOLD_ENV) or DEFAULT_QUOTA_THRESHOLD)
        except ValueError:
            parser.error(THRESHOLD_ENV + ' must be a number')
    if not 0 < args.quota_threshold <= 1:
        parser.error('quota threshold must be greater than 0 and at most 1')
    if args.quota_grace < 0 or args.usage_poll <= 0:
        parser.error('--quota-grace must be non-negative and --usage-poll positive')
    try:
        return run(args)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
