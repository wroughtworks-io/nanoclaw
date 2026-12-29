import { afterEach, describe, expect, it } from 'vitest';

import {
  _ledgerDbForTest,
  _openLedgerForTest,
  agentSlug,
  currentJobId,
  ledgerAnswered,
  ledgerBlocked,
  ledgerEnd,
  ledgerStart,
  ledgerSubagent,
  ledgerWaiting,
  requestIdOf,
  safeId,
  toContractEvent,
  type LedgerRow,
} from './ledger.js';

const TYPES = new Set([
  'handover',
  'started',
  'waiting',
  'approved',
  'rejected',
  'delivered',
  'failed',
  'blocked',
  'subagent_started',
  'subagent_finished',
]);
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const FIELDS = new Set([
  'v',
  't',
  'env',
  'agent',
  'job_id',
  'request_id',
  'type',
  'kind',
  'tool',
  'label',
  'requester',
  'from_agent',
  'subagent_id',
  'guard',
  'tokens',
]);

function rows(): LedgerRow[] {
  const db = _ledgerDbForTest()!;
  return db.prepare('SELECT * FROM events ORDER BY seq').all() as LedgerRow[];
}
function types(job: string): string[] {
  return rows()
    .filter((r) => r.job_id === job)
    .map((r) => r.type);
}
/** The contract's shape rules, mirrored (wroughtworks apps/mission-control/src/contract.mjs). */
function assertContract(e: Record<string, unknown>): void {
  for (const k of Object.keys(e)) expect(FIELDS.has(k), `field ${k}`).toBe(true);
  expect(e.v).toBe(1);
  expect(String(e.t)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  expect(['staging', 'production', 'simulated']).toContain(e.env);
  expect(String(e.agent)).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  expect(String(e.job_id)).toMatch(ID);
  expect(String(e.request_id)).toMatch(ID);
  expect(TYPES.has(String(e.type))).toBe(true);
  expect(['conversation', 'record', 'message', 'document']).toContain(e.kind);
  expect(String(e.label).length).toBeGreaterThan(0);
  expect(String(e.label).length).toBeLessThanOrEqual(80);
  expect(String(e.label)).not.toMatch(/[\n\r\t]/);
  if (e.type === 'handover') expect(e.from_agent).toBeTruthy();
  if (e.type === 'blocked') expect(e.guard).toBeTruthy();
  if (String(e.type).startsWith('subagent_')) expect(e.subagent_id).toBeTruthy();
}

const start = (job: string, session = 's1', extra: Partial<Parameters<typeof ledgerStart>[0]> = {}) =>
  ledgerStart({
    agentName: 'Klára',
    jobId: job,
    sessionId: session,
    tool: 'Slack',
    label: 'Direct message',
    requester: 'slack:U1',
    ...extra,
  });

describe('job ledger', () => {
  afterEach(() => _openLedgerForTest(null));

  it('is a no-op when off', () => {
    _openLedgerForTest(null);
    start('m1:g1');
    ledgerEnd('m1:g1', 'delivered');
    expect(currentJobId('s1')).toBeNull();
  });

  it('records a job from start to delivery with tokens, once', () => {
    _openLedgerForTest('staging');
    start('m1:g1');
    ledgerEnd('m1:g1', 'delivered', { input: 10, output: 5, cache_read: 900, cache_write: 40 });
    ledgerEnd('m1:g1', 'delivered'); // the ack fallback arrives later
    ledgerEnd('m1:g1', 'failed');
    start('m1:g1'); // a retry re-writes the waking row
    expect(types('m1:g1')).toEqual(['started', 'delivered']);
    const done = toContractEvent(rows()[1]);
    expect(done).toMatchObject({
      agent: 'klara',
      type: 'delivered',
      tokens: { input: 10, output: 5, cache_read: 900, cache_write: 40 },
    });
    for (const r of rows()) assertContract(toContractEvent(r));
    expect(currentJobId('s1')).toBeNull();
  });

  it('ignores ends and follow-ons for jobs it never saw start', () => {
    _openLedgerForTest('staging');
    ledgerEnd('context-row:g1', 'delivered');
    ledgerSubagent('context-row:g1', 'started', 'tu1');
    expect(rows()).toHaveLength(0);
  });

  it('records holds: one wait per open hold, answered once', () => {
    _openLedgerForTest('production');
    start('m2:g1');
    ledgerWaiting('s1');
    ledgerWaiting('s1'); // a second card while the first is open
    ledgerAnswered('s1', 'approve');
    ledgerAnswered('s1', 'approve'); // nothing left waiting
    ledgerWaiting('s1');
    ledgerAnswered('s1', 'reject');
    ledgerEnd('m2:g1', 'delivered');
    expect(types('m2:g1')).toEqual(['started', 'waiting', 'approved', 'waiting', 'rejected', 'delivered']);
  });

  it('never delivers while waiting or with subagents running: it closes them first', () => {
    _openLedgerForTest('staging');
    start('m3:g1');
    ledgerSubagent('m3:g1', 'started', 'tu1');
    ledgerSubagent('m3:g1', 'started', 'tu1');
    ledgerSubagent('m3:g1', 'finished', 'tu9');
    ledgerWaiting('s1');
    ledgerEnd('m3:g1', 'delivered');
    expect(types('m3:g1')).toEqual([
      'started',
      'subagent_started',
      'waiting',
      'subagent_finished',
      'rejected',
      'failed',
    ]);
  });

  it('hands work over within one request, from one agent to another', () => {
    _openLedgerForTest('staging');
    start('m4:gv', 'sv', { agentName: 'Věra' });
    ledgerEnd('m4:gv', 'delivered');
    start('a2a-1', 'sk', {
      requestId: requestIdOf('m4:gv')!,
      fromAgentName: 'Věra',
      tool: 'Agent',
      kind: 'record',
      label: 'Handed over by Věra',
    });
    expect(types('a2a-1')).toEqual(['handover', 'started']);
    const [h] = rows().filter((r) => r.job_id === 'a2a-1');
    expect(toContractEvent(h)).toMatchObject({ agent: 'klara', from_agent: 'vera', request_id: 'm4:gv' });
  });

  it("attributes a guard refusal to the session's current job", () => {
    _openLedgerForTest('staging');
    start('m5:g1', 's5');
    ledgerBlocked('s5', 'reply-routing', 'Reply kept in its own conversation');
    expect(toContractEvent(rows()[1])).toMatchObject({
      type: 'blocked',
      guard: 'reply-routing',
      label: 'Reply kept in its own conversation',
    });
  });

  it('is append-only: the database refuses UPDATE and DELETE', () => {
    const db = _openLedgerForTest('staging')!;
    start('m6:g1');
    expect(() => db.prepare("UPDATE events SET label = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
  });

  it('keeps labels to one short line and ids inside the contract', () => {
    _openLedgerForTest('staging');
    const long = 'x'.repeat(200) + ':' + 'y'.repeat(50);
    start(long, 's7', { label: 'line one\nline two ' + 'z'.repeat(100), requester: 'slack:U 1/2' });
    for (const r of rows()) assertContract(toContractEvent(r));
    expect(safeId(long)).toBe(safeId(long));
    expect(safeId(long).length).toBeLessThanOrEqual(80);
    expect(agentSlug('Klára')).toBe('klara');
    expect(agentSlug('Věra')).toBe('vera');
    expect(agentSlug('42')).toMatch(/^[a-z]/);
  });
});

describe('job ledger: refusal attribution', () => {
  afterEach(() => _openLedgerForTest(null));

  it('puts a refusal on the job the refused reply answered, not merely the latest one', () => {
    _openLedgerForTest('staging');
    start('older:g1', 's8');
    start('newer:g1', 's8');
    ledgerBlocked('s8', 'reply-routing', 'Reply kept in its own conversation', 'older:g1');
    ledgerBlocked('s8', 'rights', 'x refused', 'not-a-job');
    expect(types('older:g1')).toEqual(['started', 'blocked']);
    expect(types('newer:g1')).toEqual(['started', 'blocked']);
  });

  it('records nothing when no job is open in the session', () => {
    _openLedgerForTest('staging');
    ledgerBlocked('nobody', 'rights', 'x refused');
    expect(rows()).toHaveLength(0);
  });
});
