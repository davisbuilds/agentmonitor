import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, describe } from 'node:test';
import {
  installClaudeHooks,
  installClaudeStatuslineBridge,
  installCodexOtelConfig,
  resolveStagedClaudeHooksDir,
} from '../src/cli/hook-install.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const tempRoots: string[] = [];

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

function mkFixture(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const home = path.join(root, 'home');
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const xdgState = path.join(root, 'xdg state');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: xdgState,
  };
  return { root, home, claudeDir, codexHome, xdgState, env };
}

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

describe('upgrade-safe Node hook and Codex installers', () => {
  test('installClaudeHooks stages scripts into user state, merges JSON without jq, and uninstalls cleanly', () => {
    const { claudeDir, env } = mkFixture('amon-hook-claude-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const original = JSON.stringify({
      theme: 'dark',
      hooks: {
        SessionStart: [{
          matcher: '',
          hooks: [
            { type: 'command', command: '/opt/unrelated/session-start.sh' },
            { type: 'command', command: 'AGENTMONITOR_URL=http://127.0.0.1:7777 /opt/custom/audit.sh' },
            { type: 'command', command: 'AGENTMONITOR_URL=http://127.0.0.1:3141 /old/checkout/hooks/claude-code/session_start.sh' },
          ],
        }],
      },
    }, null, 2);
    fs.writeFileSync(settingsPath, original);

    const preview = installClaudeHooks({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3999',
      dryRun: true,
      env,
    });
    assert.equal(preview.dry_run, true);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), original);

    const installed = installClaudeHooks({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3999',
      env,
    });
    assert.equal(installed.action, 'install');
    assert.equal(installed.hooks_dir, resolveStagedClaudeHooksDir(env));
    assert.ok(installed.backup_path && fs.existsSync(installed.backup_path));
    assert.ok(fs.existsSync(path.join(installed.hooks_dir, 'session_start.sh')));
    assert.ok(fs.existsSync(path.join(installed.hooks_dir, 'send_event.sh')));
    assert.ok(fs.existsSync(path.join(installed.hooks_dir, 'python', 'session_start.py')));

    const afterInstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      theme?: string;
      hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
    };
    assert.equal(afterInstall.theme, 'dark');
    const sessionStartCmds = (afterInstall.hooks?.SessionStart ?? []).flatMap(m => m.hooks ?? []).map(h => h.command ?? '');
    assert.ok(sessionStartCmds.includes('/opt/unrelated/session-start.sh'));
    assert.ok(sessionStartCmds.includes('AGENTMONITOR_URL=http://127.0.0.1:7777 /opt/custom/audit.sh'));
    assert.equal(sessionStartCmds.some(cmd => cmd.includes('/old/checkout/')), false);
    assert.ok(sessionStartCmds.some(cmd =>
      cmd.includes('AGENTMONITOR_URL=http://127.0.0.1:3999')
      && cmd.includes('AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED=1')
      && cmd.includes(installed.hooks_dir)));

    installClaudeHooks({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:4000',
      usePython: true,
      env,
    });
    const afterPython = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as typeof afterInstall;
    const stopCmds = (afterPython.hooks?.Stop ?? []).flatMap(m => m.hooks ?? []).map(h => h.command ?? '');
    assert.ok(stopCmds.some(cmd => cmd.includes('python3 ') && cmd.includes('python/session_end.py')));
    const backups = fs.readdirSync(claudeDir).filter(name => name.startsWith('settings.json.bak.'));
    assert.equal(backups.length, 2);
    assert.ok(backups.some(name => fs.readFileSync(path.join(claudeDir, name), 'utf8') === original));

    installClaudeHooks({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:4000',
      uninstall: true,
      env,
    });
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as typeof afterInstall;
    assert.equal(afterUninstall.theme, 'dark');
    assert.deepEqual(
      (afterUninstall.hooks?.SessionStart ?? []).flatMap(m => m.hooks ?? []).map(h => h.command),
      ['/opt/unrelated/session-start.sh', 'AGENTMONITOR_URL=http://127.0.0.1:7777 /opt/custom/audit.sh'],
    );
    assert.equal(afterUninstall.hooks?.Stop, undefined);
  });

  test('installClaudeStatuslineBridge wraps, updates, and restores statusLine.command', () => {
    const { claudeDir, env } = mkFixture('amon-hook-statusline-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: 'my-custom-statusline --short' },
    }, null, 2));

    const first = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3141',
      env,
    });
    assert.equal(first.action, 'install');
    assert.ok(fs.existsSync(first.bridge_path));
    assert.equal(fs.readFileSync(first.forward_path, 'utf8'), 'my-custom-statusline --short');

    const repeat = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3141',
      env,
    });
    assert.equal(repeat.action, 'noop');

    const updated = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3999',
      env,
    });
    assert.equal(updated.action, 'update');
    assert.equal(fs.readFileSync(first.forward_path, 'utf8'), 'my-custom-statusline --short');
    const wrapped = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { statusLine?: { command?: string } };
    assert.match(wrapped.statusLine?.command ?? '', /AGENTMONITOR_URL="http:\/\/127\.0\.0\.1:3999"/);

    const restored = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3999',
      uninstall: true,
      env,
    });
    assert.equal(restored.action, 'uninstall');
    assert.equal(fs.existsSync(first.forward_path), false);
    const finalSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { statusLine?: { command?: string } };
    assert.equal(finalSettings.statusLine?.command, 'my-custom-statusline --short');
  });

  test('installClaudeStatuslineBridge uninstall keeps a statusLine.command the user set after the bridge', () => {
    const { claudeDir, env } = mkFixture('amon-hook-statusline-replaced-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: 'original-statusline' },
    }, null, 2));

    const installed = installClaudeStatuslineBridge({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env });
    assert.equal(installed.action, 'install');

    const replaced = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { statusLine: { command: string } };
    replaced.statusLine.command = 'hand-picked-statusline --long';
    fs.writeFileSync(settingsPath, JSON.stringify(replaced, null, 2));
    const beforeUninstall = fs.readFileSync(settingsPath, 'utf8');

    const preview = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3141',
      uninstall: true,
      dryRun: true,
      env,
    });
    assert.equal(preview.action, 'noop');
    assert.equal(fs.existsSync(installed.forward_path), true);

    const uninstalled = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3141',
      uninstall: true,
      env,
    });
    assert.equal(uninstalled.action, 'noop');
    assert.equal(uninstalled.backup_path, null);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), beforeUninstall);
    assert.equal(fs.existsSync(installed.forward_path), false);
  });

  test('installCodexOtelConfig installs, updates idempotently, rejects unmanaged [otel], and uninstalls', () => {
    const { codexHome, env } = mkFixture('amon-hook-codex-');
    const configPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(configPath, 'model = "gpt-5.4"\n');

    const preview = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', dryRun: true, env });
    assert.equal(preview.action, 'install');
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'model = "gpt-5.4"\n');

    const installed = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env });
    assert.equal(installed.action, 'install');
    assert.ok(installed.backup_path && fs.existsSync(installed.backup_path));
    const afterInstall = fs.readFileSync(configPath, 'utf8');
    assert.match(afterInstall, /^model = "gpt-5\.4"/);
    assert.match(afterInstall, /endpoint = "http:\/\/127\.0\.0\.1:3141\/api\/otel\/v1\/logs"/);

    assert.equal(installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env }).action, 'noop');

    const updated = installCodexOtelConfig({ url: 'http://127.0.0.1:4141', env });
    assert.equal(updated.action, 'update');
    assert.match(fs.readFileSync(configPath, 'utf8'), /endpoint = "http:\/\/127\.0\.0\.1:4141\/api\/otel\/v1\/metrics"/);

    const uninstalled = installCodexOtelConfig({ url: 'http://127.0.0.1:4141', uninstall: true, env });
    assert.equal(uninstalled.action, 'uninstall');
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'model = "gpt-5.4"\n');
    assert.equal(installCodexOtelConfig({ url: 'http://127.0.0.1:4141', uninstall: true, env }).action, 'noop');

    for (const conflict of [
      'model = "gpt-5.4"\n\n[otel]\nlog_user_prompt = false\n',
      'model = "gpt-5.4"\n\n[otel ]\nlog_user_prompt = false\n',
      'model = "gpt-5.4"\n\n[ "otel" ]\nlog_user_prompt = false\n',
      "model = \"gpt-5.4\"\n\n['otel'.exporter]\n",
      'model = "gpt-5.4"\n\n[[otel.exporters]]\n',
      'otel.log_user_prompt = false\n',
      '"otel" = { log_user_prompt = false }\n',
    ]) {
      fs.writeFileSync(configPath, conflict);
      assert.throws(
        () => installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env }),
        /Existing \[otel\] configuration/,
        conflict,
      );
    }

    fs.writeFileSync(configPath, '# [otel]\nnote = """\n[otel]\n"""\nmodel = "gpt-5.4"\n');
    assert.equal(installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env }).action, 'install');
  });

  test('preserves restrictive 0600 permissions on config.toml, settings.json, and backups', () => {
    if (process.getuid?.() === 0) return;
    const { claudeDir, codexHome, env } = mkFixture('amon-hook-perms-');
    const configPath = path.join(codexHome, 'config.toml');
    const settingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(configPath, 'model = "gpt-5.4"\n', { mode: 0o600 });
    fs.chmodSync(configPath, 0o600);
    fs.writeFileSync(settingsPath, '{"theme":"dark"}\n', { mode: 0o600 });
    fs.chmodSync(settingsPath, 0o600);

    const codexRes = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.ok(codexRes.backup_path);
    assert.equal(fs.statSync(codexRes.backup_path).mode & 0o777, 0o600);

    const claudeRes = installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env });
    assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    assert.ok(claudeRes.backup_path);
    assert.equal(fs.statSync(claudeRes.backup_path).mode & 0o777, 0o600);
  });

  test('staged pre_tool_use.sh still blocks destructive commands when jq is not on PATH', () => {
    const { root, env } = mkFixture('amon-hook-nojq-');
    const installed = installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:1', env });
    const binDir = path.join(root, 'bin-no-jq');
    fs.mkdirSync(binDir, { recursive: true });
    for (const tool of ['bash', 'awk', 'sed', 'grep', 'cat', 'dirname', 'basename', 'mkdir', 'mv', 'rm', 'date']) {
      const found = spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim();
      if (found) fs.symlinkSync(found, path.join(binDir, tool));
    }
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'));

    const hookPath = path.join(installed.hooks_dir, 'pre_tool_use.sh');
    const hookEnv = {
      PATH: binDir,
      HOME: env.HOME,
      AGENTMONITOR_URL: 'http://127.0.0.1:1',
      AGENTMONITOR_HOOK_SPOOL_DIR: path.join(root, 'spool'),
    };
    const dangerous = spawnSync('bash', [hookPath], {
      input: JSON.stringify({
        session_id: 'no-jq-test',
        tool_name: 'Bash',
        cwd: root,
        tool_input: { command: 'rm -rf /' },
      }),
      env: hookEnv,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(dangerous.status, 2, dangerous.stderr);

    const safe = spawnSync('bash', [hookPath], {
      input: JSON.stringify({
        session_id: 'no-jq-test',
        tool_name: 'Bash',
        cwd: root,
        tool_input: { command: 'ls -la' },
      }),
      env: hookEnv,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(safe.status, 0, safe.stderr);
  });

  test('CLI wires hooks install codex and claude-statusline with --dry-run and --no-input guard', async () => {
    const { main } = await import('../src/cli.js');
    const { claudeDir, codexHome, xdgState } = mkFixture('amon-hook-cli-');
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevCodex = process.env.CODEX_HOME;
    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CODEX_HOME = codexHome;
    process.env.XDG_STATE_HOME = xdgState;
    try {
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      const dryCodex = await main(
        ['/usr/local/bin/node', '/repo/dist/cli.js', 'hooks', 'install', 'codex', '--dry-run', '--json'],
        { stdout, stderr },
      );
      assert.equal(dryCodex.exitCode, 0, stderr.output);
      const parsed = JSON.parse(stdout.output) as { action: string; dry_run: boolean };
      assert.equal(parsed.action, 'install');
      assert.equal(parsed.dry_run, true);

      const blockedOut = new CaptureStream();
      const blockedErr = new CaptureStream();
      const blocked = await main(
        ['/usr/local/bin/node', '/repo/dist/cli.js', '--no-input', 'hooks', 'install', 'codex'],
        { stdout: blockedOut, stderr: blockedErr },
      );
      assert.equal(blocked.exitCode, 2);
      assert.match(blockedErr.output, /requires --force/);

      fs.writeFileSync(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: 'hand-picked-statusline' } }),
      );
      fs.writeFileSync(path.join(claudeDir, 'agentmonitor-statusline-forward.txt'), 'older-statusline');
      const staleOut = new CaptureStream();
      const staleErr = new CaptureStream();
      const stale = await main(
        ['/usr/local/bin/node', '/repo/dist/cli.js', 'hooks', 'install', 'claude-statusline', '--uninstall', '--force'],
        { stdout: staleOut, stderr: staleErr },
      );
      assert.equal(stale.exitCode, 0, staleErr.output);
      assert.match(staleOut.output, /not the current statusLine\.command/);
      assert.doesNotMatch(staleOut.output, /already installed|Restored/);
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
      if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevXdg;
    }
  });
});

describe('installers write through symlinked config files', () => {
  function mkLinkedFixture(prefix: string) {
    const fixture = mkFixture(prefix);
    const dotfiles = path.join(fixture.root, 'dotfiles');
    fs.mkdirSync(dotfiles, { recursive: true });
    return { ...fixture, dotfiles };
  }

  function siblingBackups(dir: string, base: string): string[] {
    return fs.readdirSync(dir).filter(name => name.startsWith(`${base}.bak.`));
  }

  test('installClaudeHooks keeps a symlinked settings.json and edits its target in another directory', () => {
    const { claudeDir, dotfiles, env } = mkLinkedFixture('amon-hook-link-claude-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const targetPath = path.join(dotfiles, 'settings.json');
    fs.writeFileSync(targetPath, JSON.stringify({ theme: 'dark' }));
    fs.symlinkSync(path.relative(claudeDir, targetPath), settingsPath);

    const installed = installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env });
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    const target = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { theme?: string; hooks?: Record<string, unknown> };
    assert.equal(target.theme, 'dark');
    assert.ok(target.hooks?.SessionStart);
    assert.ok(installed.backup_path);
    assert.equal(path.dirname(installed.backup_path), fs.realpathSync(dotfiles));
    assert.equal(fs.readFileSync(installed.backup_path, 'utf8'), JSON.stringify({ theme: 'dark' }));
    assert.deepEqual(siblingBackups(claudeDir, 'settings.json'), []);
    assert.deepEqual(fs.readdirSync(dotfiles).filter(name => name.endsWith('.tmp')), []);

    installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', uninstall: true, env });
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, 'utf8')), { theme: 'dark' });
    assert.deepEqual(siblingBackups(claudeDir, 'settings.json'), []);
  });

  test('installClaudeHooks creates the missing target of a dangling settings.json link', () => {
    const { claudeDir, dotfiles, env } = mkLinkedFixture('amon-hook-link-dangling-claude-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const targetPath = path.join(dotfiles, 'claude', 'settings.json');
    fs.symlinkSync(targetPath, settingsPath);

    const installed = installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env });
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    const target = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { hooks?: Record<string, unknown> };
    assert.ok(target.hooks?.SessionStart);
    assert.ok(installed.backup_path);
    assert.equal(path.dirname(installed.backup_path), fs.realpathSync(path.dirname(targetPath)));
    assert.deepEqual(siblingBackups(claudeDir, 'settings.json'), []);
  });

  test('installClaudeStatuslineBridge keeps a symlinked settings.json through install and uninstall', () => {
    const { claudeDir, dotfiles, env } = mkLinkedFixture('amon-hook-link-statusline-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const targetPath = path.join(dotfiles, 'settings.json');
    fs.writeFileSync(targetPath, JSON.stringify({ statusLine: { type: 'command', command: 'my-statusline' } }));
    fs.symlinkSync(targetPath, settingsPath);

    const installed = installClaudeStatuslineBridge({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env });
    assert.equal(installed.action, 'install');
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    const wrapped = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { statusLine?: { command?: string } };
    assert.match(wrapped.statusLine?.command ?? '', /statusline_bridge\.sh/);
    assert.ok(installed.backup_path);
    assert.equal(path.dirname(installed.backup_path), fs.realpathSync(dotfiles));

    const restored = installClaudeStatuslineBridge({
      packageRoot: PACKAGE_ROOT,
      url: 'http://127.0.0.1:3141',
      uninstall: true,
      env,
    });
    assert.equal(restored.action, 'uninstall');
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    const final = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { statusLine?: { command?: string } };
    assert.equal(final.statusLine?.command, 'my-statusline');
    assert.deepEqual(siblingBackups(claudeDir, 'settings.json'), []);
  });

  test('installCodexOtelConfig keeps a symlinked config.toml and edits its target in another directory', () => {
    const { codexHome, dotfiles, env } = mkLinkedFixture('amon-hook-link-codex-');
    const configPath = path.join(codexHome, 'config.toml');
    const targetPath = path.join(dotfiles, 'config.toml');
    fs.writeFileSync(targetPath, 'model = "gpt-5.4"\n');
    fs.symlinkSync(path.relative(codexHome, targetPath), configPath);

    const installed = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env });
    assert.equal(installed.action, 'install');
    assert.equal(fs.lstatSync(configPath).isSymbolicLink(), true);
    assert.match(fs.readFileSync(targetPath, 'utf8'), /\/api\/otel\/v1\/logs/);
    assert.ok(installed.backup_path);
    assert.equal(path.dirname(installed.backup_path), fs.realpathSync(dotfiles));
    assert.deepEqual(siblingBackups(codexHome, 'config.toml'), []);

    const uninstalled = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', uninstall: true, env });
    assert.equal(uninstalled.action, 'uninstall');
    assert.equal(fs.lstatSync(configPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'model = "gpt-5.4"\n');
    assert.deepEqual(siblingBackups(codexHome, 'config.toml'), []);
  });

  test('installCodexOtelConfig creates the missing target of a dangling config.toml link', () => {
    const { codexHome, dotfiles, env } = mkLinkedFixture('amon-hook-link-dangling-codex-');
    const configPath = path.join(codexHome, 'config.toml');
    const targetPath = path.join(dotfiles, 'codex', 'config.toml');
    fs.symlinkSync(targetPath, configPath);

    const installed = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env });
    assert.equal(installed.action, 'install');
    assert.equal(fs.lstatSync(configPath).isSymbolicLink(), true);
    assert.match(fs.readFileSync(targetPath, 'utf8'), /\/api\/otel\/v1\/logs/);
    assert.equal(installed.backup_path, null);
  });

  test('installCodexOtelConfig follows a relative .. link from inside a symlinked config directory', () => {
    const { home, dotfiles, env } = mkLinkedFixture('amon-hook-link-dotdot-');
    const realCodexDir = path.join(dotfiles, 'codex');
    fs.mkdirSync(realCodexDir, { recursive: true });
    const linkedCodexHome = path.join(home, '.codex');
    fs.symlinkSync(realCodexDir, linkedCodexHome);
    const sharedPath = path.join(dotfiles, 'shared.toml');
    fs.writeFileSync(sharedPath, 'model = "gpt-5.4"\n');
    fs.symlinkSync(path.join('..', 'shared.toml'), path.join(realCodexDir, 'config.toml'));
    const lexicalDecoy = path.join(home, 'shared.toml');
    fs.writeFileSync(lexicalDecoy, 'decoy = true\n');

    const installed = installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env: { ...env, CODEX_HOME: linkedCodexHome } });
    assert.equal(installed.action, 'install');
    assert.equal(fs.lstatSync(path.join(realCodexDir, 'config.toml')).isSymbolicLink(), true);
    assert.match(fs.readFileSync(sharedPath, 'utf8'), /\/api\/otel\/v1\/logs/);
    assert.equal(fs.readFileSync(lexicalDecoy, 'utf8'), 'decoy = true\n');
    assert.ok(installed.backup_path);
    assert.equal(path.dirname(installed.backup_path), fs.realpathSync(dotfiles));
    assert.deepEqual(siblingBackups(home, 'shared.toml'), []);
  });

  test('installers refuse a symlink loop instead of replacing it', () => {
    const { claudeDir, codexHome, env } = mkLinkedFixture('amon-hook-link-loop-');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const configPath = path.join(codexHome, 'config.toml');
    fs.symlinkSync('settings.json', settingsPath);
    fs.symlinkSync('config.toml', configPath);

    assert.throws(
      () => installClaudeHooks({ packageRoot: PACKAGE_ROOT, url: 'http://127.0.0.1:3141', env }),
      /Too many levels of symbolic links/,
    );
    assert.throws(
      () => installCodexOtelConfig({ url: 'http://127.0.0.1:3141', env }),
      /Too many levels of symbolic links/,
    );
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(configPath).isSymbolicLink(), true);
  });
});
