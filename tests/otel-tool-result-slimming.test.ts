import assert from 'node:assert/strict';
import test from 'node:test';
import { codexOtelSkillReads, slimCodexToolResultMetadata } from '../src/otel/tool-result-metadata.js';
import { extractCodexSkillNamesFromCommand, fingerprintCodexCommand } from '../src/skills/invocation-detection.js';

const provenance = {
  otel_event_name: 'codex.tool_result',
  call_id: 'test-call',
  success: false,
  decision: 'approved',
  decision_source: 'policy',
  mcp_server: 'test-tools',
  mcp_server_origin: 'config',
};
const patch = [
  '*** Begin Patch',
  '*** Update File: src/example.ts',
  '-' + 'a'.repeat(6_000),
  '+' + 'b'.repeat(5_000),
  '+const extra = true;',
  '*** End Patch',
].join('\n');

for (const field of ['arguments', 'input']) {
  for (const patchInput of [patch, { patch }, JSON.stringify({ patch })]) {
    const shape = typeof patchInput !== 'string' ? 'object' : patchInput === patch ? 'string' : 'JSON object string';
    test(`reduces an apply_patch ${shape} in ${field} to edit statistics`, () => {
      const original = { ...provenance, [field]: patchInput };
      const expected = { ...provenance, file_path: 'src/example.ts', lines_added: 2, lines_removed: 1 };
      const result = slimCodexToolResultMetadata(original, 'apply_patch');

      assert.deepEqual(result, expected);
      assert.deepEqual(slimCodexToolResultMetadata(result, 'apply_patch'), expected);
      assert.deepEqual(original, { ...provenance, [field]: patchInput });
    });
  }
}

test('strips patch and output copies from an OTEL body payload without losing existing statistics', () => {
  const original = {
    ...provenance,
    file_path: 'src/original.ts',
    lines_added: 9,
    lines_removed: 0,
    output: 'applied',
    payload: { tool_name: 'apply_patch', arguments: { patch }, input: patch, output: 'applied' },
  };
  const result = slimCodexToolResultMetadata(original, 'apply_patch');
  assert.deepEqual(result, { ...original, payload: { tool_name: 'apply_patch' } });
  assert.deepEqual(slimCodexToolResultMetadata(result, 'apply_patch'), result);
});

for (const [tool, input] of [
  ['exec', (cmd: string) => ({ arguments: cmd })],
  ['exec_command', (cmd: string) => ({ arguments: { cmd, max_output_tokens: 5_000 } })],
  ['shell', (cmd: string) => ({ arguments: { command: cmd } })],
  ['shell_command', (cmd: string) => ({ input: { command: cmd } })],
] as const) {
  test(`bounds shell metadata for ${tool} while retaining separated complete skill paths`, () => {
    const paths = ['~/.agents/skills/first/SKILL.md', '/example/skills/second/SKILL.md'];
    const command = `${'echo x\n'.repeat(200)}cat '${paths[0]}'\n${'echo y\n'.repeat(200)}cat "${paths[1]}"`;
    const output = 'x'.repeat(511) + '😀' + 'y'.repeat(3_000);
    const original = { ...provenance, ...input(command), output, content_preview: 'old preview' };

    const result = slimCodexToolResultMetadata(original, tool);
    assert.deepEqual(
      result,
      {
        ...provenance, arguments: result.arguments, output: 'x'.repeat(511),
        ...((tool === 'exec' || tool === 'exec_command') ? {
          command_fingerprint: fingerprintCodexCommand(command),
          skill_reads: [{ commandFingerprint: fingerprintCodexCommand(command), skillNames: ['first', 'second'], wrapped: false }],
        } : {}),
      },
    );
    const args = result.arguments as { cmd: string };
    assert.deepEqual(Object.keys(args), ['cmd']);
    assert.ok(args.cmd.length <= 1024);
    for (const path of paths) assert.ok(args.cmd.includes(path));
    assert.deepEqual(extractCodexSkillNamesFromCommand(args.cmd), ['first', 'second']);
    if (tool === 'exec' || tool === 'exec_command') {
      assert.deepEqual(codexOtelSkillReads(tool, result).flatMap(read => read.skillNames), ['first', 'second']);
    }
    assert.deepEqual(slimCodexToolResultMetadata(result, tool), result);
  });
}

test('normalizes command and output from an OTEL body payload without retaining copies', () => {
  const cmd = 'x'.repeat(1022) + '😀' + 'x'.repeat(500);
  const original = {
    ...provenance,
    payload: { tool_name: 'shell', input: { command: cmd }, output: 'x'.repeat(2_000) },
  };
  const result = slimCodexToolResultMetadata(original, 'shell');
  assert.deepEqual(result, {
    ...provenance,
    arguments: { cmd: 'x'.repeat(1022) + '…' },
    output: 'x'.repeat(512),
    payload: { tool_name: 'shell' },
  });
  assert.equal(original.payload.input.command, cmd);
  assert.deepEqual(slimCodexToolResultMetadata(result, 'shell'), result);
});

test('keeps the first complete skill paths that fit and skips an oversized path', () => {
  const fits = 'a'.repeat(450);
  const command = [
    'x'.repeat(2_000),
    `/~${'x'.repeat(2_000)}/oversized/SKILL.md`,
    `/${fits}/first/SKILL.md`,
    `/${fits}/second/SKILL.md`,
    `/${fits}/third/SKILL.md`,
    '/example/fourth/SKILL.md',
  ].join(' ');
  const result = slimCodexToolResultMetadata({ arguments: { cmd: command } }, 'exec');
  const cmd = (result.arguments as { cmd: string }).cmd;

  assert.ok(cmd.length <= 1024);
  assert.deepEqual(extractCodexSkillNamesFromCommand(cmd), ['first', 'second', 'fourth']);
  assert.deepEqual(slimCodexToolResultMetadata(result, 'exec'), result);
});

test('does not turn a truncated skill-looking token into an invocation', () => {
  const pathLookalike = '/example/not-a-skill/SKILL.md';
  const command = ' '.repeat(1024 - pathLookalike.length) + pathLookalike + '.backup';
  const result = slimCodexToolResultMetadata({ arguments: { cmd: command } }, 'exec');
  const cmd = (result.arguments as { cmd: string }).cmd;

  assert.ok(cmd.length <= 1024);
  assert.deepEqual(extractCodexSkillNamesFromCommand(cmd), []);
});

test('keeps a usable historical preview when output is absent and preserves other tool arguments', () => {
  const args = { query: 'show fixtures' };
  const original = { ...provenance, arguments: args, content_preview: 'x'.repeat(900) };
  const result = slimCodexToolResultMetadata(original, 'search');

  assert.deepEqual(result, { ...provenance, arguments: args, output: 'x'.repeat(512) });
  assert.deepEqual(slimCodexToolResultMetadata(result, 'search'), result);
});

test('a capped command records that its full text read no skill instead of re-reading its prefix', () => {
  const steps = Array.from({ length: 90 }, (_, index) => `echo step${index}`).join(' && ');
  const command = `sed -n '1,200p' /example/skills/unread/SKILL.md && ${steps} && echo $(git rev-parse HEAD)`;
  const result = slimCodexToolResultMetadata({ ...provenance, arguments: { cmd: command } }, 'exec_command');

  assert.ok((result.arguments as { cmd: string }).cmd.length < command.length);
  assert.equal(result.command_fingerprint, fingerprintCodexCommand(command));
  assert.deepEqual(result.skill_reads, []);
  assert.deepEqual(codexOtelSkillReads('exec_command', result), []);
  assert.deepEqual(slimCodexToolResultMetadata(result, 'exec_command'), result);
});

test('a clipped historical command retains only reads proved by its prefix', () => {
  const result = codexOtelSkillReads('exec_command', {
    arguments: { cmd: 'cat /skills/visible/SKILL.md; echo partial…\n/fixture/noise/SKILL.md' },
    command_fingerprint: fingerprintCodexCommand('the original long command'),
  });
  assert.deepEqual(result.map(read => read.skillNames), [['visible']]);
});
