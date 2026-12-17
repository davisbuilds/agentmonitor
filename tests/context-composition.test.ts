import assert from 'node:assert/strict';
import test from 'node:test';
import { contextComposition, type ContextBlock } from '../src/analytics/context-composition.js';

let ordinal = 0;
const block = (role: string, type: string, chars: number, text: string | null = null): ContextBlock =>
  ({ ordinal: ordinal++, role, type, chars, text });
const text = (role: string, body: string, chars = body.length): ContextBlock => block(role, 'text', chars, body);
const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('start-up is split into the user\'s instruction blocks, the first prompt, and the remainder', () => {
  const result = contextComposition([{
    startupTokens: 10_000,
    blocks: [
      text('developer', 'You are an agent.', 8_000),
      text('developer', '<skills_instructions>\n## Skills', 8_000),
      text('developer', '## Memory\nYou have access to a memory folder', 2_000),
      text('user', '# AGENTS.md instructions for /work/demo', 4_000),
      text('user', '<environment_context><cwd>/work/demo</cwd></environment_context>', 400),
      text('user', 'Fix the flaky test', 2_000),
      text('assistant', 'On it.', 100),
    ],
  }]);
  assert.equal(result?.sessions, 1);
  near(result?.startup.skills, 0.2);
  near(result?.startup.memory, 0.05);
  near(result?.startup.instructions, 0.1);
  near(result?.startup.prompt, 0.05);
  near(result?.startup.rest, 0.6);
});

test('what a session adds from its first reply on is shared by kind, in characters', () => {
  const result = contextComposition([{
    startupTokens: 10_000,
    blocks: [
      text('user', 'Fix the flaky test', 400),
      text('assistant', 'Looking.', 100),
      block('assistant', 'thinking', 100),
      block('assistant', 'tool_use', 200),
      block('user', 'tool_result', 400),
      text('user', '<system-reminder>Stay on task.</system-reminder>', 50),
      text('developer', '<skills_instructions>\n## Host skills', 50),
      text('user', 'Now the other one', 100),
      block('user', 'image', 9_999),
    ],
  }]);
  assert.deepEqual(result?.growth, { user: 0.1, assistant: 0.2, tool_calls: 0.2, tool_output: 0.4, harness: 0.1 });
  near(result?.startup.prompt, 0.01);
  near(result?.startup.rest, 0.99);
});

test('instruction parts are null when no transcript records them, and each share is a mean over sessions', () => {
  const session = (prompt: number, output: number) => ({
    startupTokens: 1_000,
    blocks: [text('user', 'Do the thing', prompt), block('assistant', 'tool_use', 100), block('user', 'tool_result', output)],
  });
  const result = contextComposition([session(400, 100), session(1_200, 300)]);
  assert.equal(result?.sessions, 2);
  assert.deepEqual([result?.startup.instructions, result?.startup.skills, result?.startup.memory], [null, null, null]);
  near(result?.startup.prompt, 0.2);
  near(result?.startup.rest, 0.8);
  near(result?.growth?.tool_output, (0.5 + 0.75) / 2);
});

test('recorded text larger than the first request leaves no remainder', () => {
  const result = contextComposition([{
    startupTokens: 1_000,
    blocks: [text('user', '# AGENTS.md instructions', 6_000), text('user', 'A long pasted prompt', 2_000), text('assistant', 'ok', 2)],
  }]);
  near(result?.startup.instructions, 0.75);
  near(result?.startup.prompt, 0.25);
  near(result?.startup.rest, 0);
});

test('a transcript that begins with a reply has no start-up text, and sessions without messages are not counted', () => {
  const result = contextComposition([
    { startupTokens: 1_000, blocks: [text('assistant', 'Continuing.', 100), text('user', 'Go on', 100)] },
    { startupTokens: 1_000, blocks: [] },
  ]);
  assert.equal(result?.sessions, 1);
  near(result?.startup.rest, 1);
  assert.deepEqual(result?.growth, { user: 0.5, assistant: 0.5, tool_calls: 0, tool_output: 0, harness: 0 });
  assert.equal(contextComposition([{ startupTokens: 1_000, blocks: [] }]), null);
});

test('external startupBytes attribute instructions and skills at four bytes per token while leaving unrecorded memory null', () => {
  const result = contextComposition([{
    startupTokens: 10_000,
    blocks: [
      text('user', 'Check the build', 2_000),
      text('assistant', 'Done.', 100),
    ],
    startupBytes: {
      instructions: 4_000,
      skills: 8_000,
      memory: null,
    },
  }]);
  assert.equal(result?.sessions, 1);
  near(result?.startup.instructions, 0.1);
  near(result?.startup.skills, 0.2);
  assert.equal(result?.startup.memory, null);
  near(result?.startup.prompt, 0.05);
  near(result?.startup.rest, 0.65);
});
