import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(ROOT, 'src/db/v2-queries.ts'), 'utf8');

test('Codex read-time SQL alias CTEs stay retired in v2-queries', () => {
  for (const retired of ['sessionListCte', 'browserSessionKey', 'traceSummaryRankCte', 'codexSessionAliases']) {
    assert.ok(!source.includes(retired), `${retired} should stay retired now that Codex writes native UUIDs`);
  }
});
