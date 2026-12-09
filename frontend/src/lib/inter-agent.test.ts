import { describe, expect, it } from 'vitest';
import { agentSessionFor, interAgentView, runHolding, transcriptRows } from './inter-agent';

let nextId = 1;
const message = (blocks: unknown[], role = 'agent', timestamp = '2026-12-01T10:00:00Z') => ({
  id: nextId, ordinal: nextId++, session_id: 's', role, content: JSON.stringify(blocks), timestamp,
  has_thinking: 0, has_tool_use: 0, content_length: 0,
});
const encrypted = (author: string, timestamp?: string) => message([{ type: 'agent_message', author, recipient: '/root', message_type: 'message', encrypted: true }], 'agent', timestamp);
const answer = (author: string) => message([{ type: 'agent_message', author, recipient: '/root', message_type: 'final_answer', text: 'Done.' }]);
const text = (role: string) => message([{ type: 'text', text: 'hello' }], role);

describe('transcriptRows', () => {
  it('folds each run of encrypted inter-agent messages into one summary and keeps readable ones as messages', () => {
    const rows = transcriptRows([
      text('user'),
      encrypted('/root/review', '2026-12-01T10:01:00Z'),
      encrypted('/root/tests', '2026-12-01T10:02:00Z'),
      encrypted('/root/review', '2026-12-01T10:03:00Z'),
      answer('/root/review'),
      encrypted('/root/tests', '2026-12-01T10:05:00Z'),
      text('assistant'),
    ]);
    expect(rows.map(row => row.kind)).toEqual(['message', 'encrypted', 'message', 'encrypted', 'message']);
    const run = rows[1];
    expect(run.kind === 'encrypted' && {
      count: run.messages.length, agents: run.agents, from: run.from, to: run.to,
    }).toEqual({ count: 3, agents: ['/root/review', '/root/tests'], from: '2026-12-01T10:01:00Z', to: '2026-12-01T10:03:00Z' });
    expect(rows[3].kind === 'encrypted' && rows[3].messages.length).toBe(1);
  });

  it('leaves a transcript without inter-agent messages as it was', () => {
    const plain = [text('user'), text('assistant')];
    expect(transcriptRows(plain)).toEqual(plain.map(m => ({ kind: 'message', message: m })));
  });
});

describe('runHolding', () => {
  it('finds the folded run that holds a message, so a jump can open it, and nothing for a message shown on its own', () => {
    const before = text('user');
    const first = encrypted('/root/review');
    const second = encrypted('/root/tests');
    const after = answer('/root/review');
    const rows = transcriptRows([before, first, second, after]);
    expect(runHolding(rows, first.ordinal)).toBe(first.id);
    expect(runHolding(rows, second.ordinal)).toBe(first.id);
    expect(runHolding(rows, before.ordinal)).toBeNull();
    expect(runHolding(rows, after.ordinal)).toBeNull();
  });
});

describe('interAgentView', () => {
  it('shows a message to this session as received from its author, and one it sent as sent to its recipient', () => {
    const block = { type: 'agent_message', author: '/root/review', recipient: '/root', message_type: 'final_answer', text: 'Done.' };
    expect(interAgentView(block, null)).toEqual({ direction: 'from', agent: '/root/review', type: 'final answer' });
    expect(interAgentView(block, '/root/review')).toEqual({ direction: 'to', agent: '/root', type: 'final answer' });
    expect(interAgentView({ ...block, author: '/root', recipient: '/root/review', message_type: 'new_task' }, '/root/review'))
      .toEqual({ direction: 'from', agent: '/root', type: 'new task' });
  });
});

describe('agentSessionFor', () => {
  const session = { id: 'parent', agent_handle: null, parent_session_id: null };
  const children = [
    { id: 'child-review', agent_handle: '/root/review' },
    { id: 'child-tests', agent_handle: '/root/tests' },
  ];

  it('links a subagent\'s handle to its session among the children', () => {
    expect(agentSessionFor('/root/review', session, children)).toBe('child-review');
    expect(agentSessionFor('/root/unknown', session, children)).toBeNull();
  });

  it('links a subagent\'s own parent, and never links a session to itself', () => {
    const sub = { id: 'child-review', agent_handle: '/root/review', parent_session_id: 'parent' };
    expect(agentSessionFor('/root', sub, [])).toBe('parent');
    expect(agentSessionFor('/root/review', sub, [])).toBeNull();
    expect(agentSessionFor('/root', session, children)).toBeNull();
    const nested = { id: 'grandchild', agent_handle: '/root/review/tests', parent_session_id: 'child-review' };
    expect(agentSessionFor('/root/review', nested, [])).toBe('child-review');
  });
});
