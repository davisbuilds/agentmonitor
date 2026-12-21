import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConfig } from '../src/config.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('createConfig derives projectsDir from repository ancestry when unset', () => {
  const cwd = path.join(repoRoot, 'src');
  const config = createConfig({}, cwd);

  assert.equal(config.projectsDir, path.dirname(repoRoot));
});

test('createConfig falls back to cwd when repository cannot be detected', () => {
  const cwd = path.join('/tmp', 'agentmonitor-config-test-workdir');
  const config = createConfig({}, cwd);

  assert.equal(config.projectsDir, cwd);
});

test('createConfig resolves AGENTMONITOR_PROJECTS_DIR relative to cwd', () => {
  const cwd = path.join(repoRoot, 'dist');
  const config = createConfig({ AGENTMONITOR_PROJECTS_DIR: '../workspace' }, cwd);

  assert.equal(config.projectsDir, path.resolve(cwd, '../workspace'));
});

test('createConfig defaults Claude history to the local Claude home', () => {
  const config = createConfig({}, repoRoot);

  assert.equal(config.claudeDir, path.join(os.homedir(), '.claude'));
});

test('createConfig resolves AGENTMONITOR_CLAUDE_DIR relative to cwd', () => {
  const cwd = path.join(repoRoot, 'dist');
  const config = createConfig({ AGENTMONITOR_CLAUDE_DIR: '../claude-home' }, cwd);

  assert.equal(config.claudeDir, path.resolve(cwd, '../claude-home'));
});

test('createConfig selects Claude directory by override, config directory, then home', () => {
  const env = { HOME: '/home/example', CLAUDE_CONFIG_DIR: '~/claude-config' };
  assert.equal(createConfig(env, repoRoot).claudeDir, '/home/example/claude-config');
  assert.equal(createConfig({ ...env, AGENTMONITOR_CLAUDE_DIR: 'archive' }, repoRoot).claudeDir, path.join(repoRoot, 'archive'));
  assert.equal(createConfig({ ...env, AGENTMONITOR_CLAUDE_DIR: '  ' }, repoRoot).claudeDir, '/home/example/claude-config');
  assert.equal(createConfig({ ...env, CLAUDE_CONFIG_DIR: '  ' }, repoRoot).claudeDir, '/home/example/.claude');
  assert.equal(createConfig({ ...env, CLAUDE_CONFIG_DIR: 'relative' }, repoRoot).claudeDir, path.join(repoRoot, 'relative'));
});

test('createConfig defaults antigravityDir and honors AGENTMONITOR_ANTIGRAVITY_DIR for builtin skills', () => {
  const defaults = createConfig({}, repoRoot);
  assert.equal(defaults.antigravityDir, path.join(os.homedir(), '.gemini', 'antigravity-cli'));

  const cwd = path.join(repoRoot, 'dist');
  const overridden = createConfig({ AGENTMONITOR_ANTIGRAVITY_DIR: '../agy-home' }, cwd);
  const expectedAgyDir = path.resolve(cwd, '../agy-home');
  assert.equal(overridden.antigravityDir, expectedAgyDir);
  assert.deepEqual(overridden.skillCatalogDirs, [
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills'),
    path.join(os.homedir(), '.gemini', 'config', 'skills'),
    path.join(expectedAgyDir, 'builtin', 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
  ]);
});

test('createConfig parses live tab and privacy settings', () => {
  const config = createConfig({
    AGENTMONITOR_ENABLE_LIVE_TAB: 'false',
    AGENTMONITOR_CODEX_LIVE_MODE: 'exporter',
    AGENTMONITOR_LIVE_CAPTURE_PROMPTS: '0',
    AGENTMONITOR_LIVE_CAPTURE_REASONING: 'no',
    AGENTMONITOR_LIVE_CAPTURE_TOOL_ARGUMENTS: 'off',
    AGENTMONITOR_LIVE_DIFF_PAYLOAD_MAX_BYTES: '4096',
  }, repoRoot);

  assert.equal(config.live.enabled, false);
  assert.equal(config.live.codexMode, 'exporter');
  assert.equal(config.live.capture.prompts, false);
  assert.equal(config.live.capture.reasoning, false);
  assert.equal(config.live.capture.toolArguments, false);
  assert.equal(config.live.diffPayloadMaxBytes, 4096);
});

test('Antigravity quota polling is enabled with a bounded cadence and explicit executable override', () => {
  const defaults = createConfig({}, repoRoot).quotas;
  assert.equal(defaults.antigravityPollEnabled, true);
  assert.equal(defaults.antigravityPollIntervalMs, 300_000);
  assert.equal(defaults.antigravityCommand, 'agy');
  const custom = createConfig({
    AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED: 'false',
    AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_INTERVAL_MS: '1',
    AGENTMONITOR_ANTIGRAVITY_COMMAND: ' /example/agy ',
  }, repoRoot).quotas;
  assert.equal(custom.antigravityPollEnabled, false);
  assert.equal(custom.antigravityPollIntervalMs, 300_000);
  assert.equal(custom.antigravityCommand, '/example/agy');
});

test('the Claude token file has no default and resolves like other path settings', () => {
  assert.equal(createConfig({}, repoRoot).quotas.claudeSignInFile, null);
  assert.equal(createConfig({ AGENTMONITOR_CLAUDE_SIGNIN_FILE: '  ' }, repoRoot).quotas.claudeSignInFile, null);
  assert.equal(createConfig({ AGENTMONITOR_CLAUDE_SIGNIN_FILE: ' private/token.env ' }, repoRoot).quotas.claudeSignInFile,
    path.join(repoRoot, 'private', 'token.env'));
  assert.equal(createConfig({ AGENTMONITOR_CLAUDE_SIGNIN_FILE: '~/token.env' }, repoRoot).quotas.claudeSignInFile,
    path.join(os.homedir(), 'token.env'));
});

test('createConfig parses sync exclude patterns', () => {
  const config = createConfig({
    AGENTMONITOR_SYNC_EXCLUDE_PATTERNS: ' vercel-plugin, nested/sessions , vercel-plugin ,, ',
  }, repoRoot);

  assert.deepEqual(config.sync.excludePatterns, ['vercel-plugin', path.join('nested', 'sessions')]);
});

test('createConfig defaults skillCatalogDirs to the claude, codex, antigravity, and shared agent skill homes', () => {
  const config = createConfig({}, repoRoot);

  assert.deepEqual(config.skillCatalogDirs, [
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills'),
    path.join(os.homedir(), '.gemini', 'config', 'skills'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin', 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
  ]);
});

test('createConfig honors CODEX_HOME for the codex skill catalog default', () => {
  const config = createConfig({ CODEX_HOME: '/custom/codex' }, repoRoot);

  assert.deepEqual(config.skillCatalogDirs, [
    path.join(os.homedir(), '.claude', 'skills'),
    path.join('/custom/codex', 'skills'),
    path.join(os.homedir(), '.gemini', 'config', 'skills'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin', 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
  ]);
});

test('createConfig parses AGENTMONITOR_SKILL_CATALOG_DIRS with tilde expansion and dedupe', () => {
  const config = createConfig({
    AGENTMONITOR_SKILL_CATALOG_DIRS: `~/skills-a${path.delimiter}/abs/skills-b${path.delimiter} ~/skills-a `,
  }, repoRoot);

  assert.deepEqual(config.skillCatalogDirs, [
    path.join(os.homedir(), 'skills-a'),
    '/abs/skills-b',
  ]);
});
