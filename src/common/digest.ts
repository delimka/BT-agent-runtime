// Stable sha256 digests of bytes and of JSON-compatible data.

import { createHash } from 'node:crypto';

export function sha256(data: string | Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

/** Order strings as Python does (by code point), so digests match across implementations. */
export function byCodePoint(a: string, b: string): number {
  const left = [...a].map((c) => c.codePointAt(0)!);
  const right = [...b].map((c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return left.length - right.length;
}

/** A copy of `value` with object keys in code-point order at every depth. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(byCodePoint)) result[key] = sortKeys((value as Record<string, unknown>)[key]);
    return result;
  }
  return value;
}

/** The same UTF-8 bytes for equal data regardless of key order (keys sorted by code point, no spaces). */
export function canonical(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortKeys(value)), 'utf8');
}
