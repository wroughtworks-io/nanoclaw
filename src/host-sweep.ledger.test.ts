/**
 * Job ledger vs the sweep's ack fallback (BUILD_LOG #1162). On staging, 2 of 4 jobs were recorded
 * "delivered" with no tokens: the sweep closed the job from the ack before the container's
 * ledger_turn row (which carries the tokens) was delivered, and the ledger keeps only the first
 * terminal per job. These tests run the sweep's helpers on the real mailbox schemas.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ledgerFallbackAcks, ledgerTurnsAwaitingDelivery } from './host-sweep.js';
import { _ledgerDbForTest, _openLedgerForTest, ledgerEnd, ledgerStart } from './ledger.js';
import { wrapSqliteInbound, wrapSqliteOutbound } from './mailbox/sqlite/index.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './mailbox/sqlite/schema.js';

const JOB = 'msg-1:ag-1';
const TOKENS = { input: 2, output: 226, cache_read: 24131, cache_write: 10318 };

function mailbox() {
  const rawIn = new Database(':memory:');
  rawIn.exec(INBOUND_SCHEMA);
  const rawOut = new Database(':memory:');
  rawOut.exec(OUTBOUND_SCHEMA);
  const inbound = wrapSqliteInbound(rawIn);
  const outbound = wrapSqliteOutbound(rawOut);
  let seq = 1;
  const writeOut = (id: string, kind: string, content: unknown) =>
    rawOut
      .prepare('INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, ?, ?)')
      .run(id, seq++, new Date().toISOString(), kind, typeof content === 'string' ? content : JSON.stringify(content));
  return {
    box: { getDueMessages: outbound.getDueMessages, getDeliveredIds: inbound.getDeliveredIds },
    writeOut,
    deliver: (id: string) => inbound.markDelivered(id, null),
  };
}

function rows() {
  return _ledgerDbForTest()!.prepare('SELECT type, tokens FROM events ORDER BY seq').all() as {
    type: string;
    tokens: string | null;
  }[];
}

beforeEach(() => {
  _openLedgerForTest('staging');
  ledgerStart({ agentName: 'Klára', jobId: JOB, sessionId: 's1', tool: 'Cli', label: 'Direct message' });
});
afterEach(() => _openLedgerForTest(null));

describe('sweep fallback yields to a pending ledger_turn row', () => {
  it('the losing order, unguarded: fallback first drops the tokens (the defect)', () => {
    ledgerEnd(JOB, 'delivered'); // sweep fallback, no tokens
    ledgerEnd(JOB, 'delivered', TOKENS); // container turn row, ignored
    expect(rows().map((r) => r.type)).toEqual(['started', 'delivered']);
    expect(rows()[1].tokens).toBeNull();
  });

  it('with the guard: the sweep skips the job, the turn row ends it with tokens', () => {
    const m = mailbox();
    m.writeOut('out-1', 'system', { action: 'ledger_turn', job_ids: [JOB], is_error: false, usage: null });
    const acks = [{ messageId: JOB, status: 'completed' as const }];

    const pending = ledgerTurnsAwaitingDelivery(m.box);
    expect([...pending]).toEqual([JOB]);
    for (const a of ledgerFallbackAcks(acks, pending)) ledgerEnd(a.messageId, 'delivered');
    expect(rows().map((r) => r.type)).toEqual(['started']);

    ledgerEnd(JOB, 'delivered', TOKENS); // delivery of the turn row
    expect(rows().map((r) => r.type)).toEqual(['started', 'delivered']);
    expect(JSON.parse(rows()[1].tokens!)).toEqual(TOKENS);
  });

  it('a turn row already delivered no longer holds the fallback back', () => {
    const m = mailbox();
    m.writeOut('out-1', 'system', { action: 'ledger_turn', job_ids: [JOB] });
    m.deliver('out-1');
    expect(ledgerTurnsAwaitingDelivery(m.box).size).toBe(0);
  });

  it('only ledger_turn system rows count; chat rows and other actions do not', () => {
    const m = mailbox();
    m.writeOut('out-1', 'chat', { text: `about ${JOB}` });
    m.writeOut('out-2', 'system', { action: 'ledger_subagent', job_id: JOB });
    m.writeOut('out-3', 'system', 'not json');
    expect(ledgerTurnsAwaitingDelivery(m.box).size).toBe(0);
  });

  it('a read failure falls back to closing every acked job', () => {
    const broken = {
      getDueMessages: () => {
        throw new Error('outbound unreadable');
      },
      getDeliveredIds: () => new Set<string>(),
    };
    const pending = ledgerTurnsAwaitingDelivery(broken);
    expect(pending.size).toBe(0);
    expect(ledgerFallbackAcks([{ messageId: JOB }], pending)).toHaveLength(1);
  });
});
