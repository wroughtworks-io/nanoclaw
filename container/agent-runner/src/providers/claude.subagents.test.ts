import { describe, expect, it } from 'bun:test';

import { scanSubagents } from './claude.js';

const assistant = (blocks: unknown[]) => ({ type: 'assistant', message: { content: blocks } });
const user = (blocks: unknown[]) => ({ type: 'user', message: { content: blocks } });

describe('scanSubagents (job ledger, decision 0039)', () => {
  it('opens on a Task or Agent tool call and closes on its tool_result, once each', () => {
    const open = new Set<string>();
    expect(
      scanSubagents(
        assistant([
          { type: 'text', text: 'hi' },
          { type: 'tool_use', id: 'tu1', name: 'Agent', input: { prompt: 'secret' } },
        ]),
        open,
      ),
    ).toEqual([{ type: 'subagent', phase: 'started', id: 'tu1' }]);
    expect(scanSubagents(assistant([{ type: 'tool_use', id: 'tu2', name: 'Task' }]), open)).toEqual([
      { type: 'subagent', phase: 'started', id: 'tu2' },
    ]);
    expect(scanSubagents(assistant([{ type: 'tool_use', id: 'tu1', name: 'Agent' }]), open)).toEqual([]);
    expect(scanSubagents(user([{ type: 'tool_result', tool_use_id: 'tu1', content: 'result text' }]), open)).toEqual([
      { type: 'subagent', phase: 'finished', id: 'tu1' },
    ]);
    expect(scanSubagents(user([{ type: 'tool_result', tool_use_id: 'tu1' }]), open)).toEqual([]);
    expect([...open]).toEqual(['tu2']);
  });

  it('ignores other tools, other messages and malformed content', () => {
    const open = new Set<string>();
    expect(scanSubagents(assistant([{ type: 'tool_use', id: 'b1', name: 'Bash' }]), open)).toEqual([]);
    expect(scanSubagents(user([{ type: 'tool_result', tool_use_id: 'b1' }]), open)).toEqual([]);
    expect(scanSubagents({ type: 'result' }, open)).toEqual([]);
    expect(scanSubagents(null, open)).toEqual([]);
    expect(scanSubagents({ type: 'assistant', message: { content: 'text' } }, open)).toEqual([]);
  });

  it('carries only the tool_use id, never the prompt or the result', () => {
    const open = new Set<string>();
    const out = scanSubagents(
      assistant([{ type: 'tool_use', id: 'tu3', name: 'Agent', input: { prompt: 'Maverick secret' } }]),
      open,
    );
    expect(JSON.stringify(out)).not.toContain('secret');
  });
});
