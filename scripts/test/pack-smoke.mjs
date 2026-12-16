import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') {
        srv.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, stderrLines) {
  const deadline = Date.now() + 15_000;
  let lastError = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Packed server exited early with ${child.exitCode}:\n${stderrLines.join('')}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const body = await res.json();
        if (body?.startup?.ready) return body;
      }
    } catch (err) {
      lastError = String(err);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for packed server health (${lastError}):\n${stderrLines.join('')}`);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-pack-smoke-'));
let child = null;

try {
  const packOut = execFileSync('npm', ['pack', '--pack-destination', tempDir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const packInfo = JSON.parse(packOut);
  assert.ok(Array.isArray(packInfo) && packInfo.length === 1, 'Expected single tarball entry from npm pack');
  const tarball = path.join(tempDir, packInfo[0].filename);
  const packedPaths = new Set(packInfo[0].files.map(entry => entry.path));

  for (const required of [
    'package.json',
    'dist/cli.js',
    'dist/server.js',
    'dist/pricing/data/claude.json',
    'dist/pricing/data/codex.json',
    'dist/pricing/data/gemini.json',
    'dist/pricing/data/openrouter.json',
    'frontend/dist/index.html',
    'hooks/antigravity/statusline_bridge.sh',
    'hooks/claude-code/install.sh',
    'README.md',
    'LICENSE',
  ]) {
    assert.ok(packedPaths.has(required), `Tarball missing required file: ${required}`);
  }

  for (const forbiddenPrefix of ['src/', 'tests/', 'e2e/', 'docs/', 'scripts/', '.github/', '.audits/', 'frontend/src/']) {
    const leaked = [...packedPaths].filter(entry => entry.startsWith(forbiddenPrefix));
    assert.deepEqual(leaked, [], `Tarball leaked forbidden files under ${forbiddenPrefix}`);
  }

  const nodeModulesDir = path.join(tempDir, 'prefix', 'lib', 'node_modules');
  const pkgDir = path.join(nodeModulesDir, ...pkg.name.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '--strip-components=1', '-C', pkgDir]);

  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const sourceDep = path.join(repoRoot, 'node_modules', dep);
    const targetDep = path.join(nodeModulesDir, dep);
    fs.mkdirSync(path.dirname(targetDep), { recursive: true });
    fs.symlinkSync(sourceDep, targetDep, 'dir');
  }

  const fakeHome = path.join(tempDir, 'home');
  const xdgState = path.join(tempDir, 'xdg-state');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });

  const isolatedEnv = {
    PATH: process.env.PATH ?? '',
    HOME: fakeHome,
    XDG_STATE_HOME: xdgState,
    AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED: 'false',
    AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED: 'false',
  };

  const cliEntry = path.join(pkgDir, 'dist', 'cli.js');
  const versionOut = execFileSync(process.execPath, [cliEntry, '--version'], {
    cwd: tempDir,
    env: isolatedEnv,
    encoding: 'utf8',
  }).trim();
  assert.equal(versionOut, pkg.version);

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stderrLines = [];
  child = spawn(process.execPath, [cliEntry, 'serve', '--no-watch', '--no-import', '--port', String(port)], {
    cwd: tempDir,
    env: isolatedEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', chunk => stderrLines.push(chunk.toString()));

  const health = await waitForHealth(baseUrl, child, stderrLines);
  assert.equal(health.status, 'ok');
  assert.equal(health.startup.ready, true);
  assert.equal(health.startup.error, null);
  assert.deepEqual(health.pricing.unpriced_models, []);

  const appRes = await fetch(`${baseUrl}/app/`);
  assert.equal(appRes.status, 200);
  const appHtml = await appRes.text();
  assert.match(appHtml, /<!doctype html>/i);

  const expectedDb = path.join(xdgState, 'agentmonitor', 'agentmonitor.db');
  assert.ok(fs.existsSync(expectedDb), `Expected database under XDG_STATE_HOME at ${expectedDb}`);
  assert.equal(fs.existsSync(path.join(pkgDir, 'data')), false, 'Packaged install must not write inside node_modules');

  const doctorRaw = execFileSync(process.execPath, [cliEntry, '--url', baseUrl, 'doctor', '--json'], {
    cwd: tempDir,
    env: isolatedEnv,
    encoding: 'utf8',
  });
  const doctor = JSON.parse(doctorRaw);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.checks.find(entry => entry.id === 'native_sqlite')?.status, 'pass');
  assert.equal(doctor.checks.find(entry => entry.id === 'bundled_assets')?.status, 'pass');
  assert.equal(doctor.checks.find(entry => entry.id === 'server')?.status, 'pass');

  child.kill('SIGTERM');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for packed server to exit')), 10_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  child = null;

  process.stdout.write(`pack-smoke: verified ${pkg.name}@${pkg.version} (${packedPaths.size} files)\n`);
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGKILL');
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}
