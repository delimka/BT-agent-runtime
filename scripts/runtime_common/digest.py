"""Stable sha256 digests of bytes and of JSON-compatible data."""

import hashlib
import json


def sha256(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def canonical(value):
    """The same bytes for equal data regardless of key order."""
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode(
        'utf-8', errors='surrogateescape')
