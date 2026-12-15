import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SELF = path.relative(ROOT, fileURLToPath(import.meta.url));
const SCAN_ROOTS = ['tests', 'e2e', 'frontend/src', 'scripts/test', 'scripts/verify'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.svelte-kit']);
const CODE_FILE = /\.(?:[cm]?ts|[cm]?js)$/;
const FRONTEND_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]s$/;
const LOOPBACK = /^(['"`])127\.0\.0\.1\1$/;
const LOOPBACK_HOST_PROPERTY = /\bhost\s*:\s*(['"`])127\.0\.0\.1\1/;

const WILDCARD_BIND_EXEMPTIONS = new Set<string>([]);

interface ListenCall {
  file: string;
  line: number;
  call: string;
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (CODE_FILE.test(entry.name)) files.push(full);
  }
  return files;
}

function scannedFiles(): string[] {
  return SCAN_ROOTS
    .flatMap(root => walk(path.join(ROOT, root)))
    .map(file => path.relative(ROOT, file))
    .filter(file => file !== SELF)
    .filter(file => !file.startsWith('frontend/') || FRONTEND_TEST_FILE.test(file));
}

function closingParen(source: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function topLevelArguments(inner: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') depth--;
    else if (char === ',' && depth === 0) {
      args.push(inner.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = inner.slice(start).trim();
  if (last) args.push(last);
  return args;
}

function listenCalls(file: string, source: string): ListenCall[] {
  const calls: ListenCall[] = [];
  for (const match of source.matchAll(/\.listen\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = closingParen(source, open);
    const call = source.slice(match.index + 1, close === -1 ? undefined : close + 1);
    const line = source.slice(0, match.index).split('\n').length;
    calls.push({ file, line, call });
  }
  return calls;
}

function bindsLoopback(call: string): boolean {
  const inner = call.slice(call.indexOf('(') + 1, call.lastIndexOf(')'));
  const [first, second] = topLevelArguments(inner);
  if (first?.startsWith('{')) return LOOPBACK_HOST_PROPERTY.test(first);
  return second !== undefined && LOOPBACK.test(second);
}

function wildcardBinds(): { scanned: number; offenders: ListenCall[] } {
  const calls = scannedFiles().flatMap(file => listenCalls(file, fs.readFileSync(path.join(ROOT, file), 'utf8')));
  return { scanned: calls.length, offenders: calls.filter(entry => !bindsLoopback(entry.call)) };
}

test('the detector tells a loopback bind from a bind on every interface', () => {
  const wildcard = [
    'server.listen()',
    'app.listen(0)',
    'app.listen(port)',
    'server.listen(0, () => resolve())',
    'server.listen(0, resolve)',
    'server.listen({ port: 0 })',
    'server.listen({ port: 0, host: "0.0.0.0" })',
    "server.listen(0, '0.0.0.0')",
    "server.listen(0, 'localhost')",
    'server.listen(\n  0,\n  () => { done(); },\n)',
  ];
  const loopback = [
    "app.listen(0, '127.0.0.1')",
    'app.listen(0, "127.0.0.1", () => resolve())',
    "server.listen(port, '127.0.0.1', resolve)",
    "server.listen({ port: 0, host: '127.0.0.1' })",
    "server.listen(\n  0,\n  '127.0.0.1',\n  () => { done(); },\n)",
  ];
  for (const source of wildcard) {
    const [call] = listenCalls('sample.ts', source);
    assert.equal(bindsLoopback(call.call), false, `flags ${JSON.stringify(source)}`);
  }
  for (const source of loopback) {
    const [call] = listenCalls('sample.ts', source);
    assert.equal(bindsLoopback(call.call), true, `accepts ${JSON.stringify(source)}`);
  }
});

// WHY: On macOS a server bound to every interface shares its port with any process that later binds
// 127.0.0.1 on it, and requests to 127.0.0.1 reach that other process instead of the test's server.
test('test servers bind the loopback address, not every interface', () => {
  const { scanned, offenders } = wildcardBinds();
  assert.ok(scanned >= 40, `expected at least 40 listen() calls in test code, found ${scanned}`);
  const unexpected = offenders
    .filter(entry => !WILDCARD_BIND_EXEMPTIONS.has(entry.file))
    .map(entry => `${entry.file}:${entry.line}: ${entry.call.split('\n')[0]}`);
  assert.deepEqual(unexpected, [], "start test servers with listen(port, '127.0.0.1') so no other process can answer their requests");
});

test('every wildcard-bind exemption still names a file that binds every interface', () => {
  const offendingFiles = new Set(wildcardBinds().offenders.map(entry => entry.file));
  const stale = [...WILDCARD_BIND_EXEMPTIONS].filter(file => !offendingFiles.has(file));
  assert.deepEqual(stale, [], 'remove these files from WILDCARD_BIND_EXEMPTIONS: they no longer bind every interface');
});
