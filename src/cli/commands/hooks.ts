import readline from 'node:readline/promises';
import { parseOptionSet } from '../args.js';
import { registerCommand } from '../commands.js';
import { invalidUsage } from '../errors.js';
import {
  installAntigravityStatuslineBridge,
  installClaudeHooks,
  installClaudeStatuslineBridge,
  installCodexOtelConfig,
  renderCodexOtelConfig,
} from '../hook-install.js';
import { effectiveBaseUrl } from '../http.js';
import { findPackageRoot } from '../package.js';
import { writeHuman, writeJson, writeStdout } from '../output.js';

async function confirmPrompt(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

async function requireConfirmation(
  noInput: boolean,
  force: boolean,
  commandName: string,
  question: string,
): Promise<void> {
  if (force) return;
  if (noInput) throw invalidUsage(`${commandName} requires --force when --no-input is set.`);
  const confirmed = await confirmPrompt(question);
  if (!confirmed) {
    throw invalidUsage(`${commandName} cancelled. Re-run with --force to skip confirmation.`);
  }
}

export function registerHookCommands(): void {
  registerCommand({
    name: 'hooks print-codex-config',
    group: 'Hook Commands',
    summary: 'Print Codex OTEL configuration for AgentMonitor',
    usage: 'hooks print-codex-config [--url <url>]',
    examples: ['hooks print-codex-config'],
    handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set());
      if (parsed.positionals.length > 0) throw invalidUsage('Usage: amon hooks print-codex-config [--url <url>]');
      writeStdout(ctx, renderCodexOtelConfig(effectiveBaseUrl(ctx.global.url)));
    },
  });

  registerCommand({
    name: 'hooks install claude',
    group: 'Hook Commands',
    summary: 'Install AgentMonitor Claude Code hooks (stages scripts into user state, no jq required)',
    usage: 'hooks install claude [--dry-run] [--force] [--python] [--uninstall] [--json]',
    examples: ['hooks install claude --dry-run', 'hooks install claude --force'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--dry-run', '--force', '--python', '--uninstall']));
      if (parsed.positionals.length > 0) throw invalidUsage('Usage: amon hooks install claude [options]');
      const dryRun = parsed.flags.has('--dry-run');
      const uninstall = parsed.flags.has('--uninstall');
      const usePython = parsed.flags.has('--python');
      const url = effectiveBaseUrl(ctx.global.url);
      const packageRoot = findPackageRoot();

      if (!dryRun) {
        await requireConfirmation(
          ctx.global.noInput,
          parsed.flags.has('--force'),
          'hooks install claude',
          uninstall
            ? 'Remove AgentMonitor Claude hooks from ~/.claude/settings.json?'
            : 'Install AgentMonitor Claude hooks into ~/.claude/settings.json?',
        );
      }

      const result = installClaudeHooks({
        packageRoot,
        url,
        usePython,
        uninstall,
        dryRun,
      });

      if (ctx.global.json) {
        writeJson(ctx, result);
        return;
      }
      if (dryRun) {
        writeStdout(ctx, [
          `Claude hook ${result.action} dry run`,
          `  mode: ${result.mode}`,
          `  url: ${result.url}`,
          `  hooks dir: ${result.hooks_dir}`,
          `  target: ${result.settings_path}`,
        ].join('\n'));
        return;
      }
      writeHuman(ctx, [
        result.action === 'uninstall'
          ? `Removed AgentMonitor Claude hooks from ${result.settings_path}.`
          : `Installed AgentMonitor Claude hooks (${result.mode}) into ${result.settings_path}.`,
        ...(result.action === 'install' ? [`Staged scripts: ${result.hooks_dir}`] : []),
        ...(result.backup_path ? [`Backup: ${result.backup_path}`] : []),
      ].join('\n'));
    },
  });

  registerCommand({
    name: 'hooks install claude-statusline',
    group: 'Hook Commands',
    summary: 'Wrap Claude Code statusLine.command to forward native quota and cost snapshots',
    usage: 'hooks install claude-statusline [--dry-run] [--force] [--uninstall] [--json]',
    examples: ['hooks install claude-statusline --dry-run', 'hooks install claude-statusline --force'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--dry-run', '--force', '--uninstall']));
      if (parsed.positionals.length > 0) throw invalidUsage('Usage: amon hooks install claude-statusline [options]');
      const dryRun = parsed.flags.has('--dry-run');
      const uninstall = parsed.flags.has('--uninstall');
      const url = effectiveBaseUrl(ctx.global.url);
      const packageRoot = findPackageRoot();

      if (!dryRun) {
        await requireConfirmation(
          ctx.global.noInput,
          parsed.flags.has('--force'),
          'hooks install claude-statusline',
          uninstall
            ? 'Restore the original Claude Code statusLine.command in ~/.claude/settings.json?'
            : 'Wrap Claude Code statusLine.command in ~/.claude/settings.json with AgentMonitor bridge?',
        );
      }

      const result = installClaudeStatuslineBridge({
        packageRoot,
        url,
        uninstall,
        dryRun,
      });

      if (ctx.global.json) {
        writeJson(ctx, result);
        return;
      }
      if (dryRun) {
        writeStdout(ctx, [
          `Claude statusline bridge ${result.action} dry run`,
          `  url: ${result.url}`,
          `  bridge: ${result.bridge_path}`,
          `  target: ${result.settings_path}`,
        ].join('\n'));
        return;
      }
      if (result.action === 'noop') {
        writeHuman(ctx, uninstall
          ? `Claude statusline bridge is not the current statusLine.command in ${result.settings_path}; left it unchanged and removed the saved original command.`
          : 'Claude statusline bridge is already installed.');
        return;
      }
      writeHuman(ctx, [
        result.action === 'uninstall'
          ? `Restored original Claude Code statusLine.command in ${result.settings_path}.`
          : `Installed Claude statusline bridge in ${result.settings_path}.`,
        ...(result.action !== 'uninstall' ? [`Forward command saved: ${result.forward_path}`] : []),
        ...(result.backup_path ? [`Backup: ${result.backup_path}`] : []),
      ].join('\n'));
    },
  });

  registerCommand({
    name: 'hooks install antigravity-statusline',
    group: 'Hook Commands',
    summary: 'Install or wrap Antigravity CLI statusLine.command to forward context and quota snapshots',
    usage: 'hooks install antigravity-statusline [--dry-run] [--force] [--uninstall] [--json]',
    examples: [
      'hooks install antigravity-statusline --dry-run',
      'hooks install antigravity-statusline --force',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--dry-run', '--force', '--uninstall']));
      if (parsed.positionals.length > 0) {
        throw invalidUsage('Usage: amon hooks install antigravity-statusline [options]');
      }
      const dryRun = parsed.flags.has('--dry-run');
      const uninstall = parsed.flags.has('--uninstall');
      const url = effectiveBaseUrl(ctx.global.url);
      const packageRoot = findPackageRoot();

      if (!dryRun) {
        await requireConfirmation(
          ctx.global.noInput,
          parsed.flags.has('--force'),
          'hooks install antigravity-statusline',
          uninstall
            ? 'Remove AgentMonitor Antigravity statusline bridge from ~/.gemini/antigravity-cli/settings.json?'
            : 'Configure Antigravity CLI statusLine.command in ~/.gemini/antigravity-cli/settings.json with AgentMonitor bridge?',
        );
      }

      const result = installAntigravityStatuslineBridge({
        packageRoot,
        url,
        uninstall,
        dryRun,
      });

      if (ctx.global.json) {
        writeJson(ctx, result);
        return;
      }
      if (dryRun) {
        writeStdout(ctx, [
          `Antigravity statusline bridge ${result.action} dry run`,
          `  url: ${result.url}`,
          `  bridge: ${result.bridge_path}`,
          `  target: ${result.settings_path}`,
        ].join('\n'));
        return;
      }
      if (result.action === 'noop') {
        writeHuman(ctx, uninstall
          ? result.forward_path
            ? `Antigravity statusline bridge is not the current statusLine.command in ${result.settings_path}; left it unchanged and removed the saved original command.`
            : `Antigravity statusline bridge is not installed in ${result.settings_path}.`
          : 'Antigravity statusline bridge is already installed.');
        return;
      }
      writeHuman(ctx, [
        result.action === 'uninstall'
          ? result.forward_path
            ? `Restored original Antigravity CLI statusLine.command in ${result.settings_path}.`
            : `Removed AgentMonitor Antigravity statusline bridge from ${result.settings_path}.`
          : `Installed Antigravity statusline bridge in ${result.settings_path}.`,
        ...(result.action !== 'uninstall' && result.forward_path ? [`Forward command saved: ${result.forward_path}`] : []),
        ...(result.backup_path ? [`Backup: ${result.backup_path}`] : []),
      ].join('\n'));
    },
  });

  registerCommand({
    name: 'hooks install codex',
    group: 'Hook Commands',
    summary: 'Install or update AgentMonitor Codex OTEL configuration in ~/.codex/config.toml',
    usage: 'hooks install codex [--dry-run] [--force] [--uninstall] [--json]',
    examples: ['hooks install codex --dry-run', 'hooks install codex --force'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--dry-run', '--force', '--uninstall']));
      if (parsed.positionals.length > 0) throw invalidUsage('Usage: amon hooks install codex [options]');
      const dryRun = parsed.flags.has('--dry-run');
      const uninstall = parsed.flags.has('--uninstall');
      const url = effectiveBaseUrl(ctx.global.url);

      if (!dryRun) {
        await requireConfirmation(
          ctx.global.noInput,
          parsed.flags.has('--force'),
          'hooks install codex',
          uninstall
            ? 'Remove AgentMonitor OTEL config from ~/.codex/config.toml?'
            : 'Install AgentMonitor OTEL config into ~/.codex/config.toml?',
        );
      }

      const result = installCodexOtelConfig({ url, uninstall, dryRun });
      if (ctx.global.json) {
        writeJson(ctx, result);
        return;
      }
      if (dryRun) {
        writeStdout(ctx, [
          `Codex OTEL ${result.action} dry run`,
          `  url: ${result.url}`,
          `  target: ${result.config_path}`,
          ...(result.action === 'install' || result.action === 'update' ? ['', result.block] : []),
        ].join('\n'));
        return;
      }
      if (result.action === 'noop') {
        writeHuman(ctx, uninstall
          ? `No AgentMonitor OTEL block found in ${result.config_path}.`
          : `Codex OTEL config in ${result.config_path} is already up to date.`);
        return;
      }
      writeHuman(ctx, [
        result.action === 'uninstall'
          ? `Removed AgentMonitor OTEL config from ${result.config_path}.`
          : `Installed AgentMonitor OTEL config in ${result.config_path}.`,
        ...(result.backup_path ? [`Backup: ${result.backup_path}`] : []),
      ].join('\n'));
    },
  });
}
