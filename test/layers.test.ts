// Package layers: runner -> broker -> verification -> common. Imports never point back up.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../src/', import.meta.url));
const FORBIDDEN: Record<string, string[]> = {
  common: ['verification', 'broker', 'runner'], verification: ['broker', 'runner'], broker: ['runner'],
};

test('lower layers do not import higher ones', () => {
  for (const [layer, forbidden] of Object.entries(FORBIDDEN)) {
    for (const file of readdirSync(join(SOURCE, layer)).filter((name) => name.endsWith('.ts'))) {
      const text = readFileSync(join(SOURCE, layer, file), 'utf8');
      // Static imports and re-exports (with or without bindings) and dynamic import().
      for (const [, target] of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)'([^']+)'/g)) {
        const parts = target!.split('/');
        assert.ok(!(parts[0] === '..' && forbidden.includes(parts[1]!)), layer + '/' + file + ' imports ' + target);
      }
    }
  }
});
