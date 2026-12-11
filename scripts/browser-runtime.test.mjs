import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertPatchedVersion } from './browser-runtime.cjs';

test('reject vulnerable and unidentifiable browser versions', () => {
  for (const version of ['156.0.8078.4', '156.0.8078.78', '145.0.7632.6', '159.0.8154.6', '159.0.8154.57', '', 'Chrome/156.0.8078.80', '157.0']) {
    assert.throws(() => assertPatchedVersion(version));
  }
});
test('accept the fixed boundary and subsequent releases', () => {
  for (const version of ['159.0.8154.58', '159.0.8154.59', '160.0.8195.19']) {
    assert.doesNotThrow(() => assertPatchedVersion(version));
  }
});

const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const { createHash } = await import('node:crypto');
const { spawnSync } = await import('node:child_process');

function installerFixture(t, { corrupt = false, executable = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-browser-installer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const temporary = path.join(directory, 'runner');
  fs.mkdirSync(bin);
  fs.mkdirSync(temporary);
  fs.writeFileSync(path.join(temporary, 'sentinel'), 'unrelated');
  const archive = path.join(directory, 'fixture.zip');
  const payload = path.join(directory, 'browser');
  fs.writeFileSync(payload, '#!/bin/sh\nprintf "Google Chrome for Testing 159.0.8154.59\\n"\nprintf ran >> "$BROWSER_MARKER"\n', { mode: 0o755 });
  const zip = spawnSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.write(sys.argv[2],sys.argv[3]); z.close()', archive, payload, executable ? 'chrome-linux64/chrome' : 'missing'], { encoding: 'utf8' });
  assert.equal(zip.status, 0, zip.stderr);
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (corrupt) fs.appendFileSync(archive, 'unexpected bytes');
  const installer = path.join(directory, 'install.sh');
  fs.writeFileSync(installer, fs.readFileSync(new URL('./install-browser-ci.sh', import.meta.url), 'utf8').replace(/^digest=[a-f0-9]{64}$/m, `digest=${digest}`));
  fs.writeFileSync(path.join(bin, 'uname'), '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --output ]; then shift; cp "$FIXTURE_ARCHIVE" "$1"; exit; fi\n  shift\ndone\nexit 2\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nprintf legacy >> "$BROWSER_MARKER"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'unzip'), '#!/bin/sh\nprintf extracted >> "$EXTRACTION_MARKER"\nexec /usr/bin/unzip "$@"\n', { mode: 0o755 });
  const extraction = path.join(directory, 'extracted');
  const marker = path.join(directory, 'executed');
  const environment = path.join(directory, 'github-env');
  const result = spawnSync('bash', [installer], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temporary, GITHUB_ENV: environment, FIXTURE_ARCHIVE: archive, BROWSER_MARKER: marker, EXTRACTION_MARKER: extraction },
    encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(fs.readFileSync(path.join(temporary, 'sentinel'), 'utf8'), 'unrelated');
  return { result, temporary, environment, marker, extraction };
}

test('installer verifies archive bytes before executing or publishing the browser', (t) => {
  const fixture = installerFixture(t, { corrupt: true });
  assert.notEqual(fixture.result.status, 0);
  assert.match(fixture.result.stderr, /failed SHA-256 verification/);
  assert.equal(fs.existsSync(fixture.extraction), false);
  assert.equal(fs.existsSync(fixture.marker), false);
  assert.equal(fs.existsSync(fixture.environment), false);
  assert.deepEqual(fs.readdirSync(fixture.temporary), ['sentinel']);
});

test('installer exports only the verified job-local executable', (t) => {
  const fixture = installerFixture(t);
  assert.equal(fixture.result.status, 0, fixture.result.stderr);
  assert.equal(fs.readFileSync(fixture.marker, 'utf8'), 'ran');
  const entries = Object.fromEntries(fs.readFileSync(fixture.environment, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.equal(path.dirname(entries.CHROME_FOR_TESTING_DIR), fixture.temporary);
  assert.equal(entries.PLAYWRIGHT_CHROME_EXECUTABLE_PATH, path.join(entries.CHROME_FOR_TESTING_DIR, 'chrome-linux64/chrome'));
  assert.equal(fs.existsSync(path.join(entries.CHROME_FOR_TESTING_DIR, 'chrome-linux64.zip')), false);
});

test('installer removes an incomplete archive without publishing a browser', (t) => {
  const fixture = installerFixture(t, { executable: false });
  assert.notEqual(fixture.result.status, 0);
  assert.equal(fs.existsSync(fixture.marker), false);
  assert.equal(fs.existsSync(fixture.environment), false);
  assert.deepEqual(fs.readdirSync(fixture.temporary), ['sentinel']);
});
