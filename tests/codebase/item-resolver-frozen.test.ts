import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FROZEN = path.join(ROOT, 'src', 'live', 'item-resolver-v1.ts');

test('resolver v1 imports no project code, so later normalizer changes cannot alter stored references', () => {
  const source = fs.readFileSync(FROZEN, 'utf8');
  const imports = [...source.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/gm)]
    .map(match => ({ typeOnly: Boolean(match[1]), from: match[2] }));
  assert.ok(imports.length > 0, 'the detector sees the module\'s imports');
  const valueImports = imports.filter(entry => !entry.typeOnly && !entry.from.startsWith('node:'));
  assert.deepEqual(valueImports, [], 'resolver v1 may only import node built-ins');
  assert.doesNotMatch(source, /\bimport\(/, 'no dynamic imports either');
});
