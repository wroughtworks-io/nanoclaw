import { afterEach, describe, expect, it } from 'vitest';

import { getDeliveryAction } from '../../delivery.js';
import { _ledgerDbForTest, _openLedgerForTest, ledgerStart, toContractEvent, type LedgerRow } from '../../ledger.js';
import type { Session } from '../../types.js';
import './index.js';

const session = { id: 's1', agent_group_id: 'g1' } as unknown as Session;
const rows = () =>
  (_ledgerDbForTest()!.prepare('SELECT * FROM events ORDER BY seq').all() as LedgerRow[]).map(toContractEvent);

describe('ledger module: what the container reports', () => {
  afterEach(() => _openLedgerForTest(null));

  it('ledger_turn ends every job of the batch; the first carries the SDK usage as contract tokens', async () => {
    _openLedgerForTest('staging');
    for (const id of ['m1:g1', 'm2:g1'])
      ledgerStart({ agentName: 'Marta', jobId: id, sessionId: 's1', tool: 'Slack', label: 'Direct message' });
    await getDeliveryAction('ledger_turn')!(
      {
        job_ids: ['m1:g1', 'm2:g1'],
        is_error: false,
        usage: {
          input_tokens: 1200,
          output_tokens: 340,
          cache_read_input_tokens: 51000,
          cache_creation_input_tokens: 2100,
          server_tool_use: {},
        },
      },
      session,
    );
    const ends = rows().filter((e) => e.type === 'delivered');
    expect(ends.map((e) => e.job_id)).toEqual(['m1:g1', 'm2:g1']);
    expect(ends[0].tokens).toEqual({ input: 1200, output: 340, cache_read: 51000, cache_write: 2100 });
    expect(ends[1].tokens).toBeUndefined();
  });

  it('an error turn ends its jobs as failed', async () => {
    _openLedgerForTest('staging');
    ledgerStart({ agentName: 'Marta', jobId: 'm3:g1', sessionId: 's1', tool: 'Slack', label: 'Direct message' });
    await getDeliveryAction('ledger_turn')!({ job_ids: ['m3:g1'], is_error: true, usage: null }, session);
    expect(rows().map((e) => e.type)).toEqual(['started', 'failed']);
  });

  it('ledger_subagent records a subagent inside the job and ignores malformed rows', async () => {
    _openLedgerForTest('staging');
    ledgerStart({ agentName: 'Marta', jobId: 'm4:g1', sessionId: 's1', tool: 'Slack', label: 'Direct message' });
    const act = getDeliveryAction('ledger_subagent')!;
    await act({ job_id: 'm4:g1', phase: 'started', subagent_id: 'toolu_01' }, session);
    await act({ job_id: 'm4:g1', phase: 'sideways', subagent_id: 'toolu_02' }, session);
    await act({ job_id: 'm4:g1', phase: 'finished', subagent_id: 'toolu_01' }, session);
    expect(rows().map((e) => e.type)).toEqual(['started', 'subagent_started', 'subagent_finished']);
  });
});

describe('ledger module: harness refusals', () => {
  afterEach(() => _openLedgerForTest(null));

  it("ledger_blocked records the tool name only, on the session's current job", async () => {
    _openLedgerForTest('staging');
    ledgerStart({ agentName: 'Marta', jobId: 'm9:g1', sessionId: 's1', tool: 'Slack', label: 'Direct message' });
    const act = getDeliveryAction('ledger_blocked')!;
    await act({ tool: 'mcp__raynet__deal_update' }, session);
    await act({ tool: '' }, session);
    const last = rows().at(-1)!;
    expect(last).toMatchObject({
      type: 'blocked',
      guard: 'harness',
      label: 'mcp__raynet__deal_update denied by the harness',
    });
    expect(rows()).toHaveLength(2);
  });
});

describe('ledger module: outside tool calls', () => {
  afterEach(() => _openLedgerForTest(null));

  it('ledger_tool_used records system and direction on the current job, from the tool name only', async () => {
    _openLedgerForTest('staging');
    ledgerStart({
      agentName: 'Klára',
      jobId: 'm7:g1',
      sessionId: 's1',
      kind: 'record',
      tool: 'Slack',
      label: 'Direct message',
    });
    const act = getDeliveryAction('ledger_tool_used')!;
    await act({ tool: 'mcp__notion-osobni__notion-fetch', input: 'secret page', result: 'secret' }, session);
    await act({ tool: 'mcp__nanoclaw__send_message' }, session);
    await act({ tool: 42 }, session);
    const e = rows().at(-1)!;
    expect(e).toMatchObject({
      type: 'tool_used',
      tool: 'Notion',
      direction: 'read',
      label: 'Notion read',
      kind: 'record',
    });
    expect(rows()).toHaveLength(2);
    expect(JSON.stringify(rows())).not.toContain('secret');
  });
});
