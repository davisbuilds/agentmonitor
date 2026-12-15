import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCodexQuotaSnapshot } from '../src/provider-quotas/codex.js';

function makeFakeChild(opts: {
  onStdin?: (chunk: string) => void;
  emitStdout?: (write: (line: string) => void) => void;
  exitAfterMs?: number;
}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill: () => emitter.emit('exit', 0, null),
  });

  let stdinClosed = false;
  stdin.on('data', (chunk: Buffer) => opts.onStdin?.(chunk.toString('utf8')));
  stdin.on('end', () => {
    stdinClosed = true;
    setImmediate(() => emitter.emit('exit', 0, null));
  });

  // WHY: Respond on a microtask, after the collector has installed its listeners and before any
  // timer can fire. A later turn of the event loop lets a starved runner expire a short deadline
  // before the peer has answered.
  queueMicrotask(() => {
    if (stdinClosed) return;
    opts.emitStdout?.((line) => stdout.write(line + '\n'));
    if (opts.exitAfterMs != null) {
      setTimeout(() => emitter.emit('exit', 0, null), opts.exitAfterMs);
    }
  });

  return child;
}

test('fetchCodexQuotaSnapshot parses rate limits from the JSON-RPC peer', async () => {
  let stdinBuffer = '';
  const snapshot = await fetchCodexQuotaSnapshot(2_000, {
    spawn: () =>
      makeFakeChild({
        onStdin: (chunk) => {
          stdinBuffer += chunk;
        },
        emitStdout: (write) => {
          write('{"id":1,"result":{"userAgent":"fake"}}');
          write('{"id":2,"result":{"account":{"email":"operator@example.com","planType":"plus"}}}');
          write(
            '{"id":3,"result":{"rateLimits":{"limitId":"codex","limitName":null,"primary":{"usedPercent":24,"windowDurationMins":300,"resetsAt":1780063813},"secondary":{"usedPercent":57,"windowDurationMins":10080,"resetsAt":1780188058},"credits":{"hasCredits":true,"unlimited":false,"balance":"825.62"},"planType":"plus","rateLimitReachedType":null}}}',
          );
        },
      }),
  });

  assert.equal(snapshot.status, 'available', String(snapshot.error_message));
  assert.equal(snapshot.provider, 'codex');
  assert.equal(snapshot.account_label, 'operator@example.com');
  assert.equal(snapshot.plan_type, 'plus');
  assert.equal(snapshot.limit_id, 'codex');
  assert.equal(snapshot.primary?.used_percent, 24);
  assert.equal(snapshot.primary?.window_minutes, 300);
  assert.equal(snapshot.secondary?.used_percent, 57);
  assert.equal(snapshot.credits?.balance, '825.62');
  assert.match(stdinBuffer, /"method":"initialize"/);
  assert.match(stdinBuffer, /"method":"account\/rateLimits\/read"/);
});

test('fetchCodexQuotaSnapshot does not close stdin before responses arrive', async () => {
  // WHY: This Codex CLI stopped writing when stdin ended before its response. Keep that pipe open
  // until the peer has answered.
  let stdinEndedBeforeResponse = false;
  let respondedAt: number | null = null;
  let endedAt: number | null = null;

  const snapshot = await fetchCodexQuotaSnapshot(3_000, {
    spawn: () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
      stdin.on('end', () => {
        endedAt = Date.now();
        if (respondedAt == null) stdinEndedBeforeResponse = true;
      });
      setTimeout(() => {
        respondedAt = Date.now();
        stdout.write('{"id":1,"result":{}}\n');
        stdout.write('{"id":2,"result":{"account":{"email":"a@b.c","planType":"plus"}}}\n');
        stdout.write(
          '{"id":3,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":1,"windowDurationMins":300,"resetsAt":0}}}}\n',
        );
      }, 50);
      return Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        kill: () => emitter.emit('exit', 0, null),
      });
    },
  });

  assert.equal(snapshot.status, 'available', `snapshot should succeed when the peer eventually responds: ${snapshot.error_message}`);
  assert.equal(stdinEndedBeforeResponse, false, 'stdin must not close before responses arrive');
  if (endedAt != null && respondedAt != null) {
    assert.ok(endedAt >= respondedAt, 'stdin close, if any, follows the response');
  }
});

test('fetchCodexQuotaSnapshot surfaces a diagnostic message when the peer exits silently', async () => {
  const snapshot = await fetchCodexQuotaSnapshot(1_000, {
    spawn: () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
      setImmediate(() => emitter.emit('exit', 0, null));
      return Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        kill: () => undefined,
      });
    },
  });

  assert.equal(snapshot.status, 'error');
  assert.ok(
    snapshot.error_message && snapshot.error_message.length > 0,
    `error_message should be diagnostic, got: ${JSON.stringify(snapshot.error_message)}`,
  );
});


test('quota responses arriving before account metadata retain the eventual identity', async () => {
  const snapshot = await fetchCodexQuotaSnapshot(500, {
    spawn: () => makeFakeChild({ emitStdout: write => {
      write('{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":24}}}}');
      queueMicrotask(() => write('{"id":2,"result":{"account":{"email":"operator@example.com"}}}'));
    } }),
  });
  assert.equal(snapshot.status, 'available', String(snapshot.error_message));
  assert.equal(snapshot.account_label, 'operator@example.com');
});

test('usable quota survives account errors, missing metadata, and early peer exits', async () => {
  for (const failure of ['error', 'timeout', 'exit']) {
    const snapshot = await fetchCodexQuotaSnapshot(failure === 'timeout' ? 30 : undefined, {
      spawn: () => makeFakeChild({ emitStdout: write => {
        write('{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":24}}}}');
        if (failure === 'error') write('{"id":2,"error":{"message":"account unavailable"}}');
      }, exitAfterMs: failure === 'exit' ? 5 : undefined }),
    });
    assert.equal(snapshot.status, 'available', `${failure}: ${snapshot.error_message}`);
    assert.equal(snapshot.primary?.used_percent, 24, failure);
    assert.equal(snapshot.account_label, null, failure);
  }
});

test('a peer that exits before reading its requests reports the exit instead of crashing the collector', async () => {
  const snapshot = await fetchCodexQuotaSnapshot(undefined, {
    spawn: () => {
      const stdin = new Writable({
        write: (_chunk, _encoding, callback) => callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })),
      });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
      stderr.write("error: unrecognized subcommand 'app-server'\n");
      setImmediate(() => emitter.emit('exit', 2, null));
      return Object.assign(emitter, { stdin, stdout, stderr, kill: () => undefined });
    },
  });

  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.error_message, "error: unrecognized subcommand 'app-server'");
});
