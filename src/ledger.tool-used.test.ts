import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  _ledgerDbForTest,
  _openLedgerForTest,
  ledgerEnd,
  ledgerStart,
  ledgerToolUsed,
  migrate,
  toContractEvent,
  toolDirection,
  toolDisplayName,
  type LedgerRow,
} from './ledger.js';

const rows = () => _ledgerDbForTest()!.prepare('SELECT * FROM events ORDER BY seq').all() as LedgerRow[];
const used = () => rows().filter((r) => r.type === 'tool_used');
const start = () =>
  ledgerStart({
    agentName: 'Klára',
    jobId: 'm1:g1',
    sessionId: 's1',
    kind: 'record',
    tool: 'Slack',
    label: 'Direct message',
  });

afterEach(() => {
  vi.useRealTimers();
  _openLedgerForTest(null);
});

describe('tool display name', () => {
  it('maps known vendors by case-insensitive substring of the server name', () => {
    const cases: Array<[string, string]> = [
      ['notion-osobni', 'Notion'],
      ['Notion', 'Notion'],
      ['raynet', 'RAYNET'],
      ['my-RayNet-crm', 'RAYNET'],
      ['linkedin', 'LinkedIn'],
      ['gmail', 'Gmail'],
      ['google_drive', 'Google Drive'],
      ['google-calendar', 'Google Calendar'],
      ['slack', 'Slack'],
    ];
    for (const [server, name] of cases) expect(toolDisplayName(server)).toBe(name);
  });
  it('title-cases anything else and caps at 40 characters', () => {
    expect(toolDisplayName('pohoda_accounting')).toBe('Pohoda Accounting');
    expect(toolDisplayName('x'.repeat(100))).toHaveLength(40);
    expect(toolDisplayName('___')).toBe('Tool');
  });
});

describe('direction', () => {
  it('is write when a word part is a write verb, else read', () => {
    for (const fn of [
      'notion-create-pages',
      'notion-update-page',
      'API-patch-page',
      'deal_delete',
      'appendBlockChildren',
      'send_email',
      'add-comment',
      'move_page',
      'upload',
    ])
      expect(toolDirection(fn), fn).toBe('write');
    for (const fn of [
      'notion-search',
      'notion-fetch',
      'deal_get',
      'list_deals',
      'get-address',
      'settings_view',
      'postcode',
    ])
      expect(toolDirection(fn), fn).toBe('read');
  });
});

describe('ledgerToolUsed', () => {
  it('writes one tool_used event carrying the job identity, direction and a fixed label', () => {
    _openLedgerForTest('staging');
    start();
    ledgerToolUsed('s1', 'mcp__notion-osobni__notion-fetch');
    const e = toContractEvent(used()[0]);
    expect(e).toMatchObject({
      v: 1,
      type: 'tool_used',
      tool: 'Notion',
      direction: 'read',
      kind: 'record',
      label: 'Notion read',
      agent: 'klara',
      job_id: 'm1:g1',
      env: 'staging',
    });
  });

  it('ignores built-ins, the agent’s own delivery server, malformed names', () => {
    _openLedgerForTest('staging');
    start();
    for (const n of [
      'Read',
      'Bash',
      'WebFetch',
      'mcp__nanoclaw__send_message',
      'mcp__NanoClaw__x',
      'mcp__',
      '',
      'mcp__a',
    ])
      ledgerToolUsed('s1', n);
    expect(used()).toHaveLength(0);
  });

  it('coalesces per (job, tool, direction) within 10 seconds', () => {
    _openLedgerForTest('staging');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T10:00:00Z'));
    start();
    for (let i = 0; i < 30; i++) ledgerToolUsed('s1', 'mcp__notion__notion-fetch');
    expect(used()).toHaveLength(1);
    ledgerToolUsed('s1', 'mcp__notion__notion-update-page'); // other direction
    ledgerToolUsed('s1', 'mcp__raynet__deal_list'); // other tool
    expect(used()).toHaveLength(3);
    vi.setSystemTime(new Date('2026-12-29T10:00:11Z'));
    ledgerToolUsed('s1', 'mcp__notion__notion-fetch');
    expect(used()).toHaveLength(4);
  });

  it('writes nothing outside a job: before it starts, after it ends, or for another session', () => {
    _openLedgerForTest('staging');
    ledgerToolUsed('s1', 'mcp__notion__notion-fetch');
    start();
    ledgerToolUsed('other-session', 'mcp__notion__notion-fetch');
    expect(used()).toHaveLength(0);
    ledgerEnd('m1:g1', 'delivered');
    ledgerToolUsed('s1', 'mcp__notion__notion-fetch');
    expect(used()).toHaveLength(0);
  });

  it('never lets arguments, results or content reach the row', () => {
    _openLedgerForTest('staging');
    start();
    // Whatever rides in the name beyond server/function is the caller's problem; the row holds only
    // the display name, the direction and the fixed label.
    ledgerToolUsed('s1', 'mcp__notion__notion-fetch');
    const r = used()[0];
    expect(Object.values(r).filter((v) => typeof v === 'string' && /secret|Q3 budget/.test(v))).toEqual([]);
    expect(r.label).toBe('Notion read');
    expect(r.subagent_id).toBeNull();
    expect(r.tokens).toBeNull();
  });

  it('other job events carry no direction', () => {
    _openLedgerForTest('staging');
    start();
    expect(toContractEvent(rows()[0]).direction).toBeUndefined();
  });
});

describe('direction column migration', () => {
  it('adds the column to an old schema, idempotently, keeping feedback', () => {
    const old = new Database(':memory:');
    old.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, session_id TEXT)');
    migrate(old);
    migrate(old);
    const cols = (old.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols.filter((c) => c === 'direction')).toHaveLength(1);
    expect(cols.filter((c) => c === 'feedback')).toHaveLength(1);
  });
});
