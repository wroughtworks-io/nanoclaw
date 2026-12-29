import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { reportHarnessBlock, reportToolUsed } from './providers/claude.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';

// Job ledger (Wroughtworks decision 0039): with the ledger on, a finished turn writes one
// ledger_turn system row naming the batch's jobs; with it off, nothing extra is written.

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
});
afterEach(() => {
  delete process.env.NANOCLAW_LEDGER;
  closeSessionDb();
});

function insert(id: string) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'discord', NULL, ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Alice', text: 'secret question' }));
}

function ledgerRows(): Array<Record<string, unknown>> {
  return (
    getOutboundDb().prepare("SELECT content FROM messages_out WHERE kind = 'system'").all() as Array<{
      content: string;
    }>
  )
    .map((r) => JSON.parse(r.content))
    .filter((c) => String(c.action).startsWith('ledger_'));
}

async function turn(): Promise<void> {
  const controller = new AbortController();
  const provider = new MockProvider({}, () => '<message to="discord-test">done</message>');
  const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal }).catch(() => {});
  const start = Date.now();
  while (Date.now() - start < 2000) {
    const n = getOutboundDb().prepare("SELECT COUNT(*) AS n FROM messages_out WHERE kind = 'chat'").get() as {
      n: number;
    };
    if (n.n > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 100));
  controller.abort();
  await Promise.race([loop, new Promise((r) => setTimeout(r, 200))]);
}

describe('poll loop → job ledger', () => {
  it('reports the turn and its jobs when the ledger is on, without content', async () => {
    process.env.NANOCLAW_LEDGER = '1';
    insert('m1');
    insert('m2');
    await turn();
    const rows = ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'ledger_turn', job_ids: ['m1', 'm2'], is_error: false });
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('writes nothing extra when the ledger is off', async () => {
    insert('m1');
    await turn();
    expect(ledgerRows()).toHaveLength(0);
  });
});

describe('follow-ups pushed into an open query → job ledger', () => {
  it('each turn names the job its prompt answers, not the first job of the container', async () => {
    process.env.NANOCLAW_LEDGER = '1';
    insert('m1');
    const controller = new AbortController();
    const provider = new MockProvider({}, () => '<message to="discord-test">done</message>');
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal }).catch(
      () => {},
    );
    const chats = () =>
      (getOutboundDb().prepare("SELECT COUNT(*) AS n FROM messages_out WHERE kind = 'chat'").get() as { n: number }).n;
    const waitFor = async (n: number) => {
      const start = Date.now();
      while (Date.now() - start < 5000 && chats() < n) await new Promise((r) => setTimeout(r, 50));
    };
    await waitFor(1);
    insert('m3'); // arrives while the query is still open → pushed as a follow-up
    await waitFor(2);
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 200))]);
    const turns = ledgerRows()
      .filter((r) => r.action === 'ledger_turn')
      .map((r) => r.job_ids);
    expect(turns).toEqual([['m1'], ['m3']]);
  });
});

describe('harness refusal → job ledger', () => {
  it('reports the refused tool by name only when the ledger is on', async () => {
    reportHarnessBlock('mcp__raynet__deal_update');
    await new Promise((r) => setTimeout(r, 20));
    expect(ledgerRows()).toHaveLength(0);
    process.env.NANOCLAW_LEDGER = '1';
    reportHarnessBlock('mcp__raynet__deal_update');
    await new Promise((r) => setTimeout(r, 20));
    expect(ledgerRows()).toEqual([{ action: 'ledger_blocked', tool: 'mcp__raynet__deal_update' }]);
  });
});

describe('outside tool call → job ledger', () => {
  it('reports an MCP tool name only, and only when the ledger is on', async () => {
    reportToolUsed('mcp__notion__notion-fetch');
    await new Promise((r) => setTimeout(r, 20));
    expect(ledgerRows()).toHaveLength(0);
    process.env.NANOCLAW_LEDGER = '1';
    reportToolUsed('Bash');
    reportToolUsed('Read');
    reportToolUsed('mcp__notion__notion-fetch');
    await new Promise((r) => setTimeout(r, 20));
    expect(ledgerRows()).toEqual([{ action: 'ledger_tool_used', tool: 'mcp__notion__notion-fetch' }]);
  });
});
