import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { packageVersion } from '../src/cli/package.js';

const bundleScript = path.resolve('macos/scripts/bundle.sh');

test('macos/scripts/bundle.sh resolves CFBundleShortVersionString from root package.json', () => {
  const result = spawnSync('bash', [bundleScript, '--print-version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), packageVersion());
});

test('macos/scripts/bundle.sh supports SemVer pre-release strings and rejects invalid manifests', t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-bundle-version-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const validPkg = path.join(tempDir, 'valid.json');
  fs.writeFileSync(validPkg, JSON.stringify({ name: '@davisbuilds/agentmonitor', version: '0.6.0-rc.1' }));
  const valid = spawnSync('bash', [bundleScript, '--print-version'], {
    encoding: 'utf8',
    env: { ...process.env, AGENTMONITOR_PACKAGE_JSON: validPkg },
  });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), '0.6.0-rc.1');

  const invalidPkg = path.join(tempDir, 'invalid.json');
  fs.writeFileSync(invalidPkg, JSON.stringify({ name: '@davisbuilds/agentmonitor', version: 'not-a-version' }));
  const invalid = spawnSync('bash', [bundleScript, '--print-version'], {
    encoding: 'utf8',
    env: { ...process.env, AGENTMONITOR_PACKAGE_JSON: invalidPkg },
  });
  assert.notEqual(invalid.status, 0);
});

test('macos/scripts/bundle.sh does not hardcode CFBundleShortVersionString 1.0.0', () => {
  const source = fs.readFileSync(bundleScript, 'utf8');
  assert.doesNotMatch(source, /<key>CFBundleShortVersionString<\/key>\s*<string>1\.0\.0<\/string>/);
});
