import { afterEach, describe, expect, it } from 'vitest';

import { _ledgerDbForTest, _openLedgerForTest, ledgerStart, toContractEvent, type LedgerRow } from '../ledger.js';
import { guard } from './guard.js';
import { defineGuardedAction } from './guard-actions.js';
import { ALLOW, DENY, HOLD } from './types.js';

// Job ledger (decision 0039): every refusal of an agent's action lands on the job it happened in.

const rows = () =>
  (_ledgerDbForTest()!.prepare('SELECT * FROM events ORDER BY seq').all() as LedgerRow[]).map(toContractEvent);
const agent = { kind: 'agent', agentGroupId: 'ag-1', sessionId: 'sess-g' } as const;

describe('guard → job ledger', () => {
  afterEach(() => _openLedgerForTest(null));

  it('records an agent action the guard denies, as a rights refusal on the current job', async () => {
    _openLedgerForTest('staging');
    ledgerStart({ agentName: 'Klára', jobId: 'mg1:ag-1', sessionId: 'sess-g', tool: 'Slack', label: 'Direct message' });
    const deny = defineGuardedAction({ action: 'ledgertest.deny', decide: () => DENY('no destination') });
    expect((await guard(deny, { actor: agent, payload: {} })).effect).toBe('deny');
    expect(rows().at(-1)).toMatchObject({
      type: 'blocked',
      guard: 'rights',
      label: 'ledgertest.deny refused',
      job_id: 'mg1:ag-1',
    });
  });

  it("does not record allows, holds (they wait), or a human's refused click", async () => {
    _openLedgerForTest('staging');
    ledgerStart({ agentName: 'Klára', jobId: 'mg2:ag-1', sessionId: 'sess-g', tool: 'Slack', label: 'Direct message' });
    await guard(defineGuardedAction({ action: 'ledgertest.allow', decide: () => ALLOW('ok') }), {
      actor: agent,
      payload: {},
    });
    await guard(defineGuardedAction({ action: 'ledgertest.hold', decide: () => HOLD('ask') }), {
      actor: agent,
      payload: {},
    });
    await guard(defineGuardedAction({ action: 'ledgertest.deny2', decide: () => DENY('no') }), {
      actor: { kind: 'human', userId: 'slack:U9' },
      payload: {},
    });
    expect(rows().map((e) => e.type)).toEqual(['started']);
  });
});
