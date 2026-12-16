import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after } from 'node:test';

import { formatDoctorReport, isSupportedNodeVersion, runDoctor } from '../src/cli/doctor.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-doctor-'));
after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

test('runDoctor passes when runtime, SQLite, writable DB path, and bundled assets exist', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-ok');
  const fakeHome = path.join(tempDir, 'home-ok');
  fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
  }
  fs.mkdirSync(path.join(fakeHome, '.claude', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'AGENTMONITOR_URL=http://127.0.0.1:3141 /opt/agentmonitor/hooks/claude-code/post_tool_use.sh' }] }] },
  }));

  const report = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, XDG_STATE_HOME: path.join(tempDir, 'xdg-ok') },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });

  assert.equal(report.ok, true);
  assert.equal(report.checks.find(c => c.id === 'node_runtime')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'native_sqlite')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'database')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'bundled_assets')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'agent_history')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'integrations')?.status, 'pass');
  assert.equal(report.checks.find(c => c.id === 'server')?.status, 'warn');

  const human = formatDoctorReport(report);
  assert.match(human, /doctor \(OK\)/);
  assert.match(human, /native_sqlite/);
});

test('runDoctor fails bundled_assets when dist pricing tables are missing even if src tables exist', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-src-only-pricing');
  fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'src', 'pricing', 'data'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'src', 'pricing', 'data', table), '{}');
  }

  const missingAllDist = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: path.join(tempDir, 'home-src-only') },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });
  assert.equal(missingAllDist.ok, false);
  const assetsAll = missingAllDist.checks.find(c => c.id === 'bundled_assets');
  assert.equal(assetsAll?.status, 'fail');
  assert.match(assetsAll?.summary ?? '', /dist\/pricing\/data\/claude\.json/);

  fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
  for (const table of ['claude.json', 'codex.json', 'gemini.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
  }
  const missingOneDist = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: path.join(tempDir, 'home-src-only') },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });
  assert.equal(missingOneDist.ok, false);
  const assetsOne = missingOneDist.checks.find(c => c.id === 'bundled_assets');
  assert.equal(assetsOne?.status, 'fail');
  assert.match(assetsOne?.summary ?? '', /dist\/pricing\/data\/openrouter\.json/);
});

test('runDoctor fails database check when an existing database path is not a writable regular file', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-db-perms');
  fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
  }

  const dirAsDb = path.join(tempDir, 'db-is-dir');
  fs.mkdirSync(dirAsDb, { recursive: true });
  const dirReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: path.join(tempDir, 'home-db-perms'), AGENTMONITOR_DB_PATH: dirAsDb },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });
  assert.equal(dirReport.ok, false);
  assert.equal(dirReport.checks.find(c => c.id === 'database')?.status, 'fail');
  assert.match(dirReport.checks.find(c => c.id === 'database')?.summary ?? '', /not a regular file/);

  if (process.getuid?.() !== 0) {
    const readonlyDb = path.join(tempDir, 'readonly.db');
    fs.writeFileSync(readonlyDb, '');
    fs.chmodSync(readonlyDb, 0o444);
    try {
      const roReport = await runDoctor({
        url: 'http://127.0.0.1:1',
        env: { HOME: path.join(tempDir, 'home-db-perms'), AGENTMONITOR_DB_PATH: readonlyDb },
        cwd: tempDir,
        packageRoot: pkgRoot,
      });
      assert.equal(roReport.ok, false);
      assert.equal(roReport.checks.find(c => c.id === 'database')?.status, 'fail');
      assert.match(roReport.checks.find(c => c.id === 'database')?.summary ?? '', /not readable and writable/);
    } finally {
      fs.chmodSync(readonlyDb, 0o644);
    }
  }
});

test('runDoctor reports failure when bundled frontend or pricing assets are missing', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-missing');
  fs.mkdirSync(pkgRoot, { recursive: true });
  const report = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: path.join(tempDir, 'home-empty') },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });

  assert.equal(report.ok, false);
  const assets = report.checks.find(c => c.id === 'bundled_assets');
  assert.equal(assets?.status, 'fail');
  assert.match(assets?.summary ?? '', /frontend\/dist\/index\.html/);
  assert.equal(report.checks.find(c => c.id === 'agent_history')?.status, 'warn');
});

test('isSupportedNodeVersion enforces the >=22.22.0 floor matching chokidar', () => {
  assert.equal(isSupportedNodeVersion('20.19.0'), false);
  assert.equal(isSupportedNodeVersion('22.21.9'), false);
  assert.equal(isSupportedNodeVersion('22.22.0'), true);
  assert.equal(isSupportedNodeVersion('24.24.0'), true);
});

test('runDoctor agent_history matches runtime AGENTMONITOR_CLAUDE_DIR instead of CLAUDE_CONFIG_DIR', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-claude-dir');
  const fakeHome = path.join(tempDir, 'home-no-claude');
  const customClaude = path.join(tempDir, 'custom-claude-config');
  fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
  }
  fs.mkdirSync(path.join(customClaude, 'projects'), { recursive: true });

  const mismatchReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, CLAUDE_CONFIG_DIR: customClaude },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });
  const history = mismatchReport.checks.find(c => c.id === 'agent_history');
  assert.equal(history?.status, 'warn');
  assert.match(history?.summary ?? '', /AGENTMONITOR_CLAUDE_DIR=/);

  const alignedReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, AGENTMONITOR_CLAUDE_DIR: customClaude },
    cwd: tempDir,
    packageRoot: pkgRoot,
  });
  assert.equal(alignedReport.checks.find(c => c.id === 'agent_history')?.status, 'pass');
});

test('amon doctor --json returns structured checks via the CLI', async () => {
  const { main } = await import('../src/cli.js');
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const result = await main(
    ['/usr/local/bin/node', '/repo/dist/cli.js', '--url', 'http://127.0.0.1:1', '--db-path', path.join(tempDir, 'cli.db'), 'doctor', '--json'],
    { stdout, stderr },
  );
  const parsed = JSON.parse(stdout.output) as { ok: boolean; checks: Array<{ id: string; status: string }> };
  assert.ok(Array.isArray(parsed.checks));
  assert.equal(parsed.checks.find(c => c.id === 'native_sqlite')?.status, 'pass');
  assert.equal(result.exitCode, parsed.ok ? 0 : 1);
});

function writeBundledAssets(pkgRoot: string): void {
  fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
  }
}

async function claudeHooksConfigured(env: NodeJS.ProcessEnv, pkgRoot: string): Promise<boolean> {
  const report = await runDoctor({ url: 'http://127.0.0.1:1', env, cwd: tempDir, packageRoot: pkgRoot });
  return report.checks.find(c => c.id === 'integrations')?.details.claude_hooks_configured as boolean;
}

test('runDoctor does not report Claude hooks for AgentMonitor mentions outside installed hook entries', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-hook-mentions');
  const fakeHome = path.join(tempDir, 'home-hook-mentions');
  writeBundledAssets(pkgRoot);
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
    statusLine: {
      type: 'command',
      command: 'AGENTMONITOR_URL="http://127.0.0.1:3141" "/opt/agentmonitor/hooks/claude-code/statusline_bridge.sh"',
    },
    permissions: { additionalDirectories: ['/work/agentmonitor'], allow: ['Read(/work/agentmonitor/**)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo "agentmonitor send_event.sh"' }] }] },
  }));

  assert.equal(await claudeHooksConfigured({ HOME: fakeHome }, pkgRoot), false);
});

test('runDoctor inspects the Claude settings file that amon hooks install writes', async () => {
  const { installClaudeHooks } = await import('../src/cli/hook-install.js');
  const pkgRoot = path.join(tempDir, 'pkg-hook-target');
  const fakeHome = path.join(tempDir, 'home-hook-target');
  const archive = path.join(tempDir, 'claude-archive');
  writeBundledAssets(pkgRoot);
  fs.mkdirSync(path.join(archive, 'projects'), { recursive: true });
  const env = {
    HOME: fakeHome,
    XDG_STATE_HOME: path.join(tempDir, 'xdg-hook-target'),
    AGENTMONITOR_CLAUDE_DIR: archive,
  };

  installClaudeHooks({ packageRoot: process.cwd(), url: 'http://127.0.0.1:3141', env });
  assert.equal(await claudeHooksConfigured(env, pkgRoot), true);

  installClaudeHooks({ packageRoot: process.cwd(), url: 'http://127.0.0.1:3141', env, uninstall: true });
  assert.equal(await claudeHooksConfigured(env, pkgRoot), false);
});

test('runDoctor checks conversations/ readiness per Antigravity root separately from root existence', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-agy-conv');
  const fakeHome = path.join(tempDir, 'home-agy-conv');
  writeBundledAssets(pkgRoot);
  const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
  const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');
  fs.mkdirSync(cliRoot, { recursive: true });

  const rootOnlyReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, XDG_STATE_HOME: path.join(tempDir, 'xdg-agy-conv') },
    cwd: tempDir,
    packageRoot: pkgRoot,
    antigravityCliProbe: () => ({ available: false }),
  });
  const rootOnlyHistory = rootOnlyReport.checks.find(c => c.id === 'agent_history');
  assert.equal(rootOnlyHistory?.status, 'warn');
  assert.match(rootOnlyHistory?.summary ?? '', /conversations\//);
  const rootOnlyAgr = rootOnlyHistory?.details.antigravity as {
    path: string;
    exists: boolean;
    root_exists: boolean;
    conversations_exists: boolean;
    roots: Array<{ path: string; root_exists: boolean; conversations_path: string; conversations_exists: boolean; exists: boolean }>;
  };
  assert.equal(rootOnlyAgr.path, cliRoot);
  assert.equal(rootOnlyAgr.root_exists, true);
  assert.equal(rootOnlyAgr.conversations_exists, false);
  assert.equal(rootOnlyAgr.exists, false);
  assert.equal(rootOnlyAgr.roots.length, 2);
  assert.equal(rootOnlyAgr.roots[0]?.root_exists, true);
  assert.equal(rootOnlyAgr.roots[0]?.conversations_exists, false);
  assert.equal(rootOnlyAgr.roots[0]?.conversations_path, path.join(cliRoot, 'conversations'));
  assert.equal(rootOnlyAgr.roots[1]?.root_exists, false);
  assert.equal(rootOnlyAgr.roots[1]?.conversations_exists, false);

  fs.mkdirSync(path.join(desktopRoot, 'conversations'), { recursive: true });
  const desktopReadyReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, XDG_STATE_HOME: path.join(tempDir, 'xdg-agy-conv') },
    cwd: tempDir,
    packageRoot: pkgRoot,
    antigravityCliProbe: () => ({ available: false }),
  });
  const desktopReadyHistory = desktopReadyReport.checks.find(c => c.id === 'agent_history');
  assert.equal(desktopReadyHistory?.status, 'pass');
  const desktopReadyAgr = desktopReadyHistory?.details.antigravity as typeof rootOnlyAgr;
  assert.equal(desktopReadyAgr.exists, true);
  assert.equal(desktopReadyAgr.conversations_exists, true);
  assert.equal(desktopReadyAgr.roots[0]?.conversations_exists, false);
  assert.equal(desktopReadyAgr.roots[1]?.conversations_exists, true);
});

test('runDoctor reports antigravity_cli availability and >= 1.5.22 quota-polling readiness hermetically', async () => {
  const pkgRoot = path.join(tempDir, 'pkg-agy-cli');
  const fakeHome = path.join(tempDir, 'home-agy-cli');
  writeBundledAssets(pkgRoot);
  const baseOpts = {
    url: 'http://127.0.0.1:1',
    env: { HOME: fakeHome, XDG_STATE_HOME: path.join(tempDir, 'xdg-agy-cli') },
    cwd: tempDir,
    packageRoot: pkgRoot,
  };

  const missingReport = await runDoctor({
    ...baseOpts,
    antigravityCliProbe: () => ({ available: false, error: 'ENOENT' }),
  });
  assert.equal(missingReport.ok, true);
  const missingCheck = missingReport.checks.find(c => c.id === 'antigravity_cli');
  assert.equal(missingCheck?.status, 'warn');
  assert.equal(missingCheck?.details.available, false);
  assert.equal(missingCheck?.details.quota_polling_ready, false);
  assert.match(missingCheck?.summary ?? '', /not found/i);

  const oldReport = await runDoctor({
    ...baseOpts,
    antigravityCliProbe: () => ({ available: true, version: '1.5.21' }),
  });
  assert.equal(oldReport.ok, true);
  const oldCheck = oldReport.checks.find(c => c.id === 'antigravity_cli');
  assert.equal(oldCheck?.status, 'warn');
  assert.equal(oldCheck?.details.available, true);
  assert.equal(oldCheck?.details.version, '1.5.21');
  assert.equal(oldCheck?.details.quota_polling_ready, false);
  assert.match(oldCheck?.summary ?? '', /1\.5\.22/);

  const readyReport = await runDoctor({
    ...baseOpts,
    antigravityCliProbe: () => ({ available: true, version: '1.5.22' }),
  });
  assert.equal(readyReport.ok, true);
  const readyCheck = readyReport.checks.find(c => c.id === 'antigravity_cli');
  assert.equal(readyCheck?.status, 'pass');
  assert.equal(readyCheck?.details.available, true);
  assert.equal(readyCheck?.details.version, '1.5.22');
  assert.equal(readyCheck?.details.quota_polling_ready, true);
  assert.match(readyCheck?.summary ?? '', /1\.5\.22/);

  const newerReport = await runDoctor({
    ...baseOpts,
    antigravityCliProbe: () => ({ available: true, version: '1.5.32' }),
  });
  const newerCheck = newerReport.checks.find(c => c.id === 'antigravity_cli');
  assert.equal(newerCheck?.status, 'pass');
  assert.equal(newerCheck?.details.quota_polling_ready, true);
});

test('runDoctor detects installed Antigravity statusline bridge in integrations', async () => {
  const { installAntigravityStatuslineBridge } = await import('../src/cli/hook-install.js');
  const pkgRoot = path.join(tempDir, 'pkg-agy-statusline-doc');
  const fakeHome = path.join(tempDir, 'home-agy-statusline-doc');
  writeBundledAssets(pkgRoot);
  const env = {
    HOME: fakeHome,
    XDG_STATE_HOME: path.join(tempDir, 'xdg-agy-statusline-doc'),
  };

  const beforeReport = await runDoctor({
    url: 'http://127.0.0.1:1',
    env,
    cwd: tempDir,
    packageRoot: pkgRoot,
    antigravityCliProbe: () => ({ available: false }),
  });
  assert.equal(beforeReport.checks.find(c => c.id === 'integrations')?.details.antigravity_statusline_configured, false);

  installAntigravityStatuslineBridge({ packageRoot: process.cwd(), url: 'http://127.0.0.1:3141', env });
  const afterInstall = await runDoctor({
    url: 'http://127.0.0.1:1',
    env,
    cwd: tempDir,
    packageRoot: pkgRoot,
    antigravityCliProbe: () => ({ available: false }),
  });
  const integrations = afterInstall.checks.find(c => c.id === 'integrations');
  assert.equal(integrations?.status, 'pass');
  assert.equal(integrations?.details.antigravity_statusline_configured, true);
  assert.match(integrations?.summary ?? '', /Antigravity statusline/);

  installAntigravityStatuslineBridge({ packageRoot: process.cwd(), url: 'http://127.0.0.1:3141', env, uninstall: true });
  const afterUninstall = await runDoctor({
    url: 'http://127.0.0.1:1',
    env,
    cwd: tempDir,
    packageRoot: pkgRoot,
    antigravityCliProbe: () => ({ available: false }),
  });
  assert.equal(afterUninstall.checks.find(c => c.id === 'integrations')?.details.antigravity_statusline_configured, false);
});
