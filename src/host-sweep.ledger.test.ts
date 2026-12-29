/**
 * Job ledger vs the sweep's ack fallback (BUILD_LOG #1162–#1164). On staging, jobs were recorded
 * "delivered" without tokens: a message pushed into an open query is acked at push time, before
 * the turn that answers it, and the sweep closed the job from that ack; the ledger keeps one
 * terminal per job, so the container's later ledger_turn row (with the tokens) was dropped.
 * The sweep now only notes the ack (ledgerAcked) and closes it once the container has stopped
 * (ledgerSettle), leaving any job whose turn row still awaits delivery to that row.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ledgerTurnsAwaitingDelivery } from './host-sweep.js';
import { _ledgerDbForTest, _openLedgerForTest, ledgerAcked, ledgerEnd, ledgerSettle, ledgerStart } from './ledger.js';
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

const events = () =>
  _ledgerDbForTest()!.prepare('SELECT type, tokens FROM events ORDER BY seq').all() as {
    type: string;
    tokens: string | null;
  }[];
const pending = () => (_ledgerDbForTest()!.prepare('SELECT COUNT(*) AS n FROM pending_end').get() as { n: number }).n;

beforeEach(() => {
  _openLedgerForTest('staging');
  ledgerStart({ agentName: 'Klára', jobId: JOB, sessionId: 's1', tool: 'Cli', label: 'Direct message' });
});
afterEach(() => _openLedgerForTest(null));

describe('the defect, reproduced', () => {
  it('closing from the ack first drops the tokens the turn row brings', () => {
    ledgerEnd(JOB, 'delivered'); // old fallback, at ack time
    ledgerEnd(JOB, 'delivered', TOKENS); // the turn row, later: ignored
    expect(events().map((e) => e.type)).toEqual(['started', 'delivered']);
    expect(events()[1].tokens).toBeNull();
  });
});

describe('ack noted, settled when the container stops', () => {
  it('a follow-up acked at push time keeps its tokens: the turn row ends it, settle adds nothing', () => {
    ledgerAcked(JOB, 's1', 'delivered'); // pushed into the open query → acked at once
    expect(events().map((e) => e.type)).toEqual(['started']);
    ledgerEnd(JOB, 'delivered', TOKENS); // its turn's ledger_turn row
    ledgerSettle('s1'); // container stopped later
    expect(events().map((e) => e.type)).toEqual(['started', 'delivered']);
    expect(JSON.parse(events()[1].tokens!)).toEqual(TOKENS);
    expect(pending()).toBe(0);
  });

  it('a job whose turn row never came is closed once the container has stopped, with the ack outcome', () => {
    ledgerAcked(JOB, 's1', 'failed');
    ledgerSettle('s1');
    expect(events().map((e) => e.type)).toEqual(['started', 'failed']);
    expect(pending()).toBe(0);
  });

  it('settle leaves a job to its turn row while that row awaits delivery', () => {
    const m = mailbox();
    m.writeOut('out-1', 'system', { action: 'ledger_turn', job_ids: [JOB], is_error: false });
    ledgerAcked(JOB, 's1', 'delivered');
    ledgerSettle('s1', ledgerTurnsAwaitingDelivery(m.box));
    expect(events().map((e) => e.type)).toEqual(['started']);
    expect(pending()).toBe(1);
    ledgerEnd(JOB, 'delivered', TOKENS); // the row is delivered
    m.deliver('out-1');
    ledgerSettle('s1', ledgerTurnsAwaitingDelivery(m.box));
    expect(events().map((e) => e.type)).toEqual(['started', 'delivered']);
    expect(JSON.parse(events()[1].tokens!)).toEqual(TOKENS);
    expect(pending()).toBe(0);
  });

  it('history is not noted: unknown and already-ended jobs leave pending_end empty', () => {
    ledgerAcked('never-started', 's1', 'delivered');
    ledgerEnd(JOB, 'delivered', TOKENS);
    ledgerAcked(JOB, 's1', 'delivered');
    expect(pending()).toBe(0);
  });

  it('settle touches only its own session', () => {
    ledgerAcked(JOB, 's1', 'delivered');
    ledgerSettle('s2');
    expect(events().map((e) => e.type)).toEqual(['started']);
    expect(pending()).toBe(1);
  });

  it('with the ledger off, noting and settling do nothing', () => {
    _openLedgerForTest(null);
    expect(() => {
      ledgerAcked(JOB, 's1', 'delivered');
      ledgerSettle('s1');
    }).not.toThrow();
  });
});

describe('turn rows awaiting delivery', () => {
  it('a delivered turn row no longer counts', () => {
    const m = mailbox();
    m.writeOut('out-1', 'system', { action: 'ledger_turn', job_ids: [JOB] });
    expect([...ledgerTurnsAwaitingDelivery(m.box)]).toEqual([JOB]);
    m.deliver('out-1');
    expect(ledgerTurnsAwaitingDelivery(m.box).size).toBe(0);
  });

  it('only ledger_turn system rows count; chat rows, other actions and non-JSON do not', () => {
    const m = mailbox();
    m.writeOut('out-1', 'chat', { text: `about ${JOB}` });
    m.writeOut('out-2', 'system', { action: 'ledger_subagent', job_id: JOB });
    m.writeOut('out-3', 'system', 'not json');
    expect(ledgerTurnsAwaitingDelivery(m.box).size).toBe(0);
  });

  it('a read failure yields nothing held back, so settle still closes', () => {
    const broken = {
      getDueMessages: () => {
        throw new Error('outbound unreadable');
      },
      getDeliveredIds: () => new Set<string>(),
    };
    expect(ledgerTurnsAwaitingDelivery(broken).size).toBe(0);
  });
});
