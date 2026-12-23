import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agy-dir-')));
const fakeHome = path.join(tempDir, 'home');
const previousHome = process.env.HOME;
const previousAgyDir = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');
process.env.HOME = fakeHome;

const { discoverAntigravityLogs } = await import('../src/import/antigravity.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { runDoctor } = await import('../src/cli/doctor.js');

after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousAgyDir === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
  else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = previousAgyDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedConversation(root: string): string {
  const file = path.join(root, 'conversations', 'agy-dir-conv.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

async function doctorAntigravityPath(): Promise<string> {
  const report = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { ...process.env },
    cwd: process.cwd(),
    packageRoot: path.join(tempDir, 'pkg'),
  });
  const history = report.checks.find(check => check.id === 'agent_history');
  return (history!.details.antigravity as { path: string }).path;
}

test('a ~ AGENTMONITOR_ANTIGRAVITY_DIR resolves to the same home directory for importer, watcher and doctor', async () => {
  const root = path.join(fakeHome, 'agy-history');
  const conversation = seedConversation(root);
  process.env.AGENTMONITOR_ANTIGRAVITY_DIR = '~/agy-history';

  assert.deepEqual(discoverAntigravityLogs(), [conversation]);
  assert.equal(antigravityHarnessAdapter.resolveRootDir(), root);
  assert.equal(await doctorAntigravityPath(), root);
});

test('a relative AGENTMONITOR_ANTIGRAVITY_DIR resolves to one absolute directory for every reader', async () => {
  const root = path.join(tempDir, 'relative-agy');
  const conversation = seedConversation(root);
  process.env.AGENTMONITOR_ANTIGRAVITY_DIR = path.relative(process.cwd(), root);

  assert.deepEqual(discoverAntigravityLogs(), [conversation]);
  assert.equal(antigravityHarnessAdapter.resolveRootDir(), root);
  assert.equal(await doctorAntigravityPath(), root);
});
