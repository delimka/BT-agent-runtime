"""Atomic file replacement and UTC timestamps."""

from datetime import datetime, timezone
import os
import tempfile
import time

REPLACE_RETRIES = (0.05, 0.1, 0.2, 0.4, 0.8)


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def atomic_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        for delay in REPLACE_RETRIES + (None,):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                # Sync clients and editors can hold the target briefly on Windows.
                if delay is None:
                    raise
                time.sleep(delay)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
