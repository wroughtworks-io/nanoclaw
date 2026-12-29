import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  _ledgerDbForTest,
  _openLedgerForTest,
  classifyReaction,
  cleanEmoji,
  ledgerDelivered,
  ledgerEnd,
  ledgerFeedback,
  ledgerStart,
  migrate,
  toContractEvent,
  type LedgerRow,
} from './ledger.js';

const rows = () => _ledgerDbForTest()!.prepare('SELECT * FROM events ORDER BY seq').all() as LedgerRow[];
const fb = () => rows().filter((r) => r.type === 'feedback' || r.type === 'feedback_removed');

const startJob = (job = 'm1:g1') =>
  ledgerStart({
    agentName: 'Klára',
    jobId: job,
    requestId: 'req-1',
    kind: 'record',
    sessionId: 's1',
    tool: 'Slack',
    label: 'Direct message',
    requester: 'slack:U1',
  });
const delivered = (ts = '1700000000.000100', extra = {}) =>
  ledgerDelivered({ platform: 'slack', channel: 'C1', ts, jobId: 'm1:g1', ...extra });
const react = (over: Partial<Parameters<typeof ledgerFeedback>[0]> = {}) =>
  ledgerFeedback({
    platform: 'slack',
    channel: 'C1',
    ts: '1700000000.000100',
    added: true,
    rawEmoji: '+1',
    requester: 'slack:U9',
    ...over,
  });

describe('reaction mapping', () => {
  it('maps the contract table and strips skin tones', () => {
    for (const e of ['+1', 'thumbsup', 'heart', 'white_check_mark', 'tada', 'raised_hands', 'clap'])
      expect(classifyReaction(e)).toBe('positive');
    for (const e of ['-1', 'thumbsdown', 'x', 'no_entry', 'disappointed']) expect(classifyReaction(e)).toBe('negative');
    expect(classifyReaction('eyes')).toBe('other');
    expect(classifyReaction('+1::skin-tone-3')).toBe('positive');
    expect(classifyReaction('-1::skin-tone-6')).toBe('negative');
    expect(classifyReaction('clap::skin-tone-2')).toBe('positive');
    expect(cleanEmoji(':+1::skin-tone-3:')).toBe('+1');
    expect(cleanEmoji('+1::skin-tone-3')).toBe('+1');
  });
});

describe('job ledger: feedback', () => {
  afterEach(() => _openLedgerForTest(null));

  it('records the delivered ts and ties a reaction to the job, copying its identity', () => {
    _openLedgerForTest('staging');
    startJob();
    delivered();
    expect(_ledgerDbForTest()!.prepare('SELECT job_id, agent FROM delivered_messages').all()).toEqual([
      { job_id: 'm1:g1', agent: 'klara' },
    ]);
    react({ rawEmoji: '+1::skin-tone-3' });
    const [r] = fb();
    expect(r).toMatchObject({
      type: 'feedback',
      feedback: 'positive',
      requester: 'slack:U9',
      label: 'Reaction :+1:',
      job_id: 'm1:g1',
      request_id: 'req-1',
      kind: 'record',
      agent: 'klara',
      tool: 'Slack',
      env: 'staging',
    });
    const e = toContractEvent(r);
    expect(e.feedback).toBe('positive');
    expect(e).not.toHaveProperty('session_id');
  });

  it('writes feedback_removed on removal', () => {
    _openLedgerForTest('staging');
    startJob();
    delivered();
    react({ rawEmoji: 'thumbsdown' });
    react({ rawEmoji: 'thumbsdown', added: false });
    react({ rawEmoji: 'eyes' });
    expect(fb().map((r) => [r.type, r.feedback])).toEqual([
      ['feedback', 'negative'],
      ['feedback_removed', 'negative'],
      ['feedback', 'other'],
    ]);
  });

  it('is accepted after the job has ended', () => {
    _openLedgerForTest('staging');
    startJob();
    delivered();
    ledgerEnd('m1:g1', 'delivered');
    react();
    expect(rows().map((r) => r.type)).toEqual(['started', 'delivered', 'feedback']);
  });

  it('writes nothing for an unknown ts, a file-only upload, or another instance', () => {
    _openLedgerForTest('staging');
    startJob();
    delivered('file-1700000000000');
    delivered('1700000000.000100', { instance: 'slack-b' });
    react({ ts: '9.9' });
    react({ ts: 'file-1700000000000' });
    react({ instance: 'slack-a' });
    expect(fb()).toHaveLength(0);
    react({ instance: 'slack-b' });
    expect(fb()).toHaveLength(1);
  });

  it('does not record a delivery for an unknown job', () => {
    _openLedgerForTest('staging');
    delivered();
    expect(_ledgerDbForTest()!.prepare('SELECT COUNT(*) AS n FROM delivered_messages').get()).toEqual({ n: 0 });
  });

  it('does nothing when the ledger is off', () => {
    _openLedgerForTest(null);
    delivered();
    react();
    expect(_ledgerDbForTest()).toBeNull();
  });

  it('stays append-only', () => {
    _openLedgerForTest('staging');
    startJob();
    delivered();
    react();
    expect(() => _ledgerDbForTest()!.prepare("UPDATE events SET feedback = 'x'").run()).toThrow(/append-only/);
    expect(() => _ledgerDbForTest()!.prepare('DELETE FROM events').run()).toThrow(/append-only/);
  });

  it('adds the feedback column to an existing database, idempotently', () => {
    const old = new Database(':memory:');
    old.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, session_id TEXT)');
    migrate(old);
    migrate(old);
    const cols = (old.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols.filter((c) => c === 'feedback')).toHaveLength(1);
  });
});
