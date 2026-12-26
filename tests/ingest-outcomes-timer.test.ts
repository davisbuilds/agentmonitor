import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ingest-outcomes-timer-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let closeDb: (() => void) | undefined;

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('counts are stored by a timer every 15 seconds, with no request and no other call', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  const { countIngestOutcomes } = await import('../src/drift/ingest-outcomes.js');
  const db = connection.getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  initSchema();
  const stored = () => db.prepare('SELECT name, count FROM harness_ingest_outcomes ORDER BY name').all();

  countIngestOutcomes([{ agentType: 'codex', channel: 'otel_log', name: 'codex.tool_result', outcome: 'mapped' }]);
  t.mock.timers.tick(14_999);
  assert.deepEqual(stored(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(stored(), [{ name: 'codex.tool_result', count: 1 }]);

  countIngestOutcomes([{ agentType: 'codex', channel: 'otel_log', name: 'codex.tool_result', outcome: 'mapped', count: 2 }]);
  t.mock.timers.tick(15_000);
  assert.deepEqual(stored(), [{ name: 'codex.tool_result', count: 3 }]);
});
