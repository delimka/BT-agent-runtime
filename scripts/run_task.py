#!/usr/bin/env python3
"""Run one approved file-backed task with bounded Claude/Codex quota fallback."""

import sys

from agent_handoff.cli import main


if __name__ == '__main__':
    sys.exit(main())
