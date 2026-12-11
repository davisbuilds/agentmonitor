import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDbPath } from '../db-path.js';
import { readRuntimeOwner } from '../runtime-ownership.js';
import { findPackageRoot, packageVersion } from './package.js';
import { effectiveBaseUrl, fetchJson } from './http.js';
import { formatTable, sanitizeTerminal } from './output.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  status: DoctorCheckStatus;
  summary: string;
  details: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  package_root: string;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  url?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  packageRoot?: string;
}

function nearestExistingDir(targetPath: string): string {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return fs.statSync(current).isDirectory() ? current : path.dirname(current);
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 22;

export function isSupportedNodeVersion(version: string): boolean {
  const [rawMajor, rawMinor] = version.split('.');
  const major = Number.parseInt(rawMajor ?? '', 10);
  const minor = Number.parseInt(rawMinor ?? '', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

function checkNodeRuntime(): DoctorCheck {
  const version = process.versions.node;
  const major = Number.parseInt(version.split('.')[0] ?? '0', 10);
  const supported = isSupportedNodeVersion(version);
  return {
    id: 'node_runtime',
    status: supported ? 'pass' : 'fail',
    summary: supported
      ? `Node.js v${version} (${process.platform}/${process.arch})`
      : `Node.js v${version} is below the required >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 floor`,
    details: { version, major, platform: process.platform, arch: process.arch },
  };
}

async function checkNativeSqlite(): Promise<DoctorCheck> {
  try {
    const { default: Database } = await import('better-sqlite3');
    const mem = new Database(':memory:');
    try {
      const row = mem.prepare('SELECT sqlite_version() AS version').get() as { version: string };
      return {
        id: 'native_sqlite',
        status: 'pass',
        summary: `better-sqlite3 loaded (SQLite ${row.version})`,
        details: { sqlite_version: row.version },
      };
    } finally {
      mem.close();
    }
  } catch (err) {
    return {
      id: 'native_sqlite',
      status: 'fail',
      summary: `Failed to load better-sqlite3: ${err instanceof Error ? err.message : String(err)}`,
      details: { error: String(err) },
    };
  }
}

const REQUIRED_PRICING_TABLES = ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json'] as const;

function checkDatabase(env: NodeJS.ProcessEnv, cwd: string, installRoot: string): DoctorCheck {
  const dbPath = path.resolve(cwd, resolveDbPath(env, installRoot));
  const exists = fs.existsSync(dbPath);
  const parentDir = path.dirname(dbPath);
  const checkDir = nearestExistingDir(parentDir);
  let dirWritable: boolean;
  try {
    fs.accessSync(checkDir, fs.constants.W_OK);
    dirWritable = true;
  } catch {
    dirWritable = false;
  }

  let fileRegular = true;
  let fileAccessible = true;
  if (exists) {
    try {
      fileRegular = fs.statSync(dbPath).isFile();
    } catch {
      fileRegular = false;
    }
    if (fileRegular) {
      try {
        fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
      } catch {
        fileAccessible = false;
      }
    } else {
      fileAccessible = false;
    }
  }

  const ok = dirWritable && fileRegular && fileAccessible;
  const owner = exists && fileRegular ? readRuntimeOwner(dbPath) : null;
  let summary: string;
  if (!dirWritable) {
    summary = `Database directory is not writable: ${checkDir}`;
  } else if (exists && !fileRegular) {
    summary = `Database path is not a regular file: ${dbPath}`;
  } else if (exists && !fileAccessible) {
    summary = `Database file is not readable and writable: ${dbPath}`;
  } else {
    summary = `${dbPath} (${exists ? 'exists' : 'will be created'}, ${owner ? `owned by PID ${owner.pid}` : 'no active lock'})`;
  }

  return {
    id: 'database',
    status: ok ? 'pass' : 'fail',
    summary,
    details: {
      db_path: dbPath,
      exists,
      writable: ok,
      dir_writable: dirWritable,
      file_regular: fileRegular,
      file_accessible: fileAccessible,
      checked_dir: checkDir,
      active_owner_pid: owner?.pid ?? null,
    },
  };
}

function checkBundledAssets(pkgRoot: string): DoctorCheck {
  const frontendIndex = path.join(pkgRoot, 'frontend', 'dist', 'index.html');
  const distPricingDir = path.join(pkgRoot, 'dist', 'pricing', 'data');
  const hasFrontend = fs.existsSync(frontendIndex);
  const missingPricingTables = REQUIRED_PRICING_TABLES.filter(
    file => !fs.existsSync(path.join(distPricingDir, file)),
  );
  const hasPricing = missingPricingTables.length === 0;
  const ok = hasFrontend && hasPricing;
  const missing: string[] = [];
  if (!hasFrontend) missing.push('frontend/dist/index.html');
  for (const file of missingPricingTables) {
    missing.push(`dist/pricing/data/${file}`);
  }
  return {
    id: 'bundled_assets',
    status: ok ? 'pass' : 'fail',
    summary: ok
      ? 'Frontend bundle and pricing tables present'
      : `Missing build artifacts: ${missing.join(', ')}`,
    details: {
      frontend_index_exists: hasFrontend,
      pricing_tables_exists: hasPricing,
      pricing_dir: distPricingDir,
      missing_pricing_tables: missingPricingTables,
    },
  };
}

function resolveUserPath(value: string, cwd: string, home: string): string {
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  return path.resolve(cwd, expanded);
}

function checkAgentHistory(env: NodeJS.ProcessEnv, cwd: string): DoctorCheck {
  const home = env.HOME?.trim() || os.homedir();
  // WHY: Match src/config.ts resolveClaudeDir so doctor inspects the same directory the importer reads.
  const claudeRoot = env.AGENTMONITOR_CLAUDE_DIR?.trim()
    ? resolveUserPath(env.AGENTMONITOR_CLAUDE_DIR.trim(), cwd, home)
    : path.join(home, '.claude');
  const codexRoot = env.CODEX_HOME?.trim()
    ? resolveUserPath(env.CODEX_HOME.trim(), cwd, home)
    : path.join(home, '.codex');
  const antigravityRoot = env.AGENTMONITOR_ANTIGRAVITY_DIR?.trim()
    ? resolveUserPath(env.AGENTMONITOR_ANTIGRAVITY_DIR.trim(), cwd, home)
    : path.join(home, '.gemini', 'antigravity-cli');

  const roots = {
    claude: { path: path.join(claudeRoot, 'projects'), exists: fs.existsSync(path.join(claudeRoot, 'projects')) },
    codex: { path: path.join(codexRoot, 'sessions'), exists: fs.existsSync(path.join(codexRoot, 'sessions')) },
    antigravity: { path: antigravityRoot, exists: fs.existsSync(antigravityRoot) },
  };
  const found = Object.entries(roots).filter(([, info]) => info.exists).map(([name]) => name);
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim()
    ? resolveUserPath(env.CLAUDE_CONFIG_DIR.trim(), cwd, home)
    : null;
  const claudeDirMismatch = Boolean(
    claudeConfigDir && !env.AGENTMONITOR_CLAUDE_DIR?.trim() && claudeConfigDir !== claudeRoot,
  );
  return {
    id: 'agent_history',
    status: found.length > 0 ? 'pass' : 'warn',
    summary: found.length > 0
      ? `Found local history roots: ${found.join(', ')}`
      : claudeDirMismatch
        ? `No history at ${claudeRoot}; set AGENTMONITOR_CLAUDE_DIR=${claudeConfigDir} to import from CLAUDE_CONFIG_DIR`
        : 'No local Claude, Codex, or Antigravity history roots found yet',
    details: {
      ...roots,
      ...(claudeDirMismatch ? { claude_config_dir_unset_hint: claudeConfigDir } : {}),
    },
  };
}

function checkIntegrations(env: NodeJS.ProcessEnv, cwd: string): DoctorCheck {
  const home = env.HOME?.trim() || os.homedir();
  const claudeEnv = env.AGENTMONITOR_CLAUDE_DIR?.trim() || env.CLAUDE_CONFIG_DIR?.trim();
  const claudeSettings = path.join(
    claudeEnv ? resolveUserPath(claudeEnv, cwd, home) : path.join(home, '.claude'),
    'settings.json',
  );
  const codexConfig = path.join(
    env.CODEX_HOME?.trim() ? resolveUserPath(env.CODEX_HOME.trim(), cwd, home) : path.join(home, '.codex'),
    'config.toml',
  );

  let claudeHooksConfigured = false;
  if (fs.existsSync(claudeSettings)) {
    try {
      const content = fs.readFileSync(claudeSettings, 'utf8');
      claudeHooksConfigured = content.includes('/hooks/claude-code/')
        || content.includes('AGENTMONITOR_URL')
        || content.includes('send_event.sh')
        || content.includes('agentmonitor');
    } catch {
      claudeHooksConfigured = false;
    }
  }
  let codexOtelConfigured = false;
  if (fs.existsSync(codexConfig)) {
    try {
      const content = fs.readFileSync(codexConfig, 'utf8');
      codexOtelConfigured = content.includes('[otel') && (content.includes('/api/otel/') || content.includes('agentmonitor'));
    } catch {
      codexOtelConfigured = false;
    }
  }

  const configured: string[] = [];
  if (claudeHooksConfigured) configured.push('Claude hooks');
  if (codexOtelConfigured) configured.push('Codex OTEL');
  return {
    id: 'integrations',
    status: configured.length > 0 ? 'pass' : 'warn',
    summary: configured.length > 0
      ? `Live integrations detected: ${configured.join(', ')}`
      : 'Optional live hooks/OTEL not detected (transcript history still imports automatically)',
    details: {
      claude_hooks_configured: claudeHooksConfigured,
      codex_otel_configured: codexOtelConfigured,
    },
  };
}

async function checkServer(baseUrl: string): Promise<DoctorCheck> {
  try {
    const health = await fetchJson(`${baseUrl}/api/health`, 1000) as {
      status?: string;
      startup?: { ready?: boolean; error?: string | null };
      build?: { stale?: boolean };
      pricing?: { unpriced_models?: unknown[] };
    };
    const startupError = health?.startup?.error ?? null;
    if (health?.status !== 'ok' || startupError) {
      return {
        id: 'server',
        status: 'fail',
        summary: `Server at ${baseUrl} reported an error: ${startupError ?? health?.status ?? 'unknown'}`,
        details: { url: baseUrl, reachable: true, health },
      };
    }
    const stale = Boolean(health?.build?.stale);
    const unpricedCount = Array.isArray(health?.pricing?.unpriced_models) ? health.pricing.unpriced_models.length : 0;
    const ready = Boolean(health?.startup?.ready);
    const status: DoctorCheckStatus = stale || !ready || unpricedCount > 0 ? 'warn' : 'pass';
    const notes: string[] = [];
    if (!ready) notes.push('warming up');
    if (stale) notes.push('restart needed');
    if (unpricedCount > 0) notes.push(`${unpricedCount} unpriced model(s)`);
    return {
      id: 'server',
      status,
      summary: notes.length > 0
        ? `Server reachable at ${baseUrl} (${notes.join(', ')})`
        : `Server healthy and ready at ${baseUrl}`,
      details: { url: baseUrl, reachable: true, ready, stale, unpriced_models: unpricedCount },
    };
  } catch {
    return {
      id: 'server',
      status: 'warn',
      summary: `No running server at ${baseUrl} (start with \`amon serve\`)`,
      details: { url: baseUrl, reachable: false },
    };
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const pkgRoot = options.packageRoot ?? findPackageRoot();
  const baseUrl = options.url
    ? effectiveBaseUrl(options.url)
    : options.env
      ? (options.env.AGENTMONITOR_URL || `http://${options.env.AGENTMONITOR_HOST || '127.0.0.1'}:${options.env.AGENTMONITOR_PORT || '3141'}`).replace(/\/+$/, '')
      : effectiveBaseUrl();

  const checks: DoctorCheck[] = [
    checkNodeRuntime(),
    await checkNativeSqlite(),
    checkDatabase(env, cwd, pkgRoot),
    checkBundledAssets(pkgRoot),
    checkAgentHistory(env, cwd),
    checkIntegrations(env, cwd),
    await checkServer(baseUrl),
  ];

  return {
    ok: checks.every(check => check.status !== 'fail'),
    version: packageVersion(),
    package_root: pkgRoot,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const rows = [
    ['CHECK', 'STATUS', 'SUMMARY'],
    ...report.checks.map(check => [
      check.id,
      check.status.toUpperCase(),
      sanitizeTerminal(check.summary),
    ]),
  ];
  return [
    `AgentMonitor v${sanitizeTerminal(report.version)} doctor (${report.ok ? 'OK' : 'ISSUES FOUND'})`,
    formatTable(rows),
  ].join('\n');
}
