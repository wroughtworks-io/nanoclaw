/**
 * Nábor (decision 0034). The rule under test: a message reaches the Mac
 * worker's queue only through an Approve click by a configured approver, and
 * it reaches it verbatim — judged in host code, through the real approvals
 * response handler.
 */
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestDb, closeDb, runMigrations, createAgentGroup, createMessagingGroup, getDb } from './db/index.js';
import { createSession, getPendingApproval } from './db/sessions.js';
import { ensureContainerConfig, updateContainerConfigScalars } from './db/container-configs.js';
import { parseNaborApprovers } from './cli/resources/groups.js';
import type { Session } from './types.js';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-nabor' };
});

const TEST_DIR = '/tmp/nanoclaw-test-nabor';
const now = () => new Date().toISOString();
const RENE = 'testchat:URENE';
const VLADA = 'testchat:UVLADA';
const PROFILE = 'https://www.linkedin.com/in/jana-novakova-123/';
const TEXT = 'Dobrý den, paní Nováková,\n\nrád bych s Vámi probral…\n\nVladimír';
let session: Session;

async function propose(over: Record<string, unknown> = {}) {
  const { holdProposal } = await import('./nabor.js');
  return holdProposal(session, {
    profile: PROFILE,
    name: 'Jana Nováková',
    headline: 'Project Manager, X',
    reason: 'Vede rezidenční projekty v Praze.',
    text: TEXT,
    ...over,
  });
}

async function proposeViaModule(): Promise<string> {
  await import('./modules/nabor/index.js');
  const { getDeliveryAction } = await import('./delivery.js');
  await getDeliveryAction('nabor_propose')!(
    { profile: PROFILE, name: 'Jana Nováková', headline: null, reason: 'Vede projekty.', text: TEXT },
    session,
  );
  const row = await getDb().get<{ id: string; approval_id: string }>(
    `SELECT id, approval_id FROM nabor_sends ORDER BY created_at DESC LIMIT 1`,
  );
  return row!.approval_id;
}

async function click(approvalId: string, userId: string, value = 'approve') {
  const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
  return handleApprovalsResponse({
    questionId: approvalId,
    value,
    userId,
    channelType: 'testchat',
    platformId: 'testchat:C1',
    threadId: null,
  });
}

const queued = () => {
  const dir = path.join(TEST_DIR, 'nabor', 'ag-1', 'approved');
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    : [];
};

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({ id: 'ag-1', name: 'Nábor', folder: 'nabor', agent_provider: null, created_at: now() });
  await ensureContainerConfig('ag-1', 'claude');
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'testchat',
    platform_id: 'testchat:C1',
    instance: 'testchat',
    name: 'nabor',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  session = {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: 'mg-1',
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  } as Session;
  await createSession(session);
});
afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const enable = () =>
  updateContainerConfigScalars('ag-1', { nabor_approvers: parseNaborApprovers(`${RENE}=rene,${VLADA}=vlada`) });

describe('parseNaborApprovers', () => {
  it('parses pairs, turns off, and refuses malformed input', () => {
    expect(JSON.parse(parseNaborApprovers('slack:U1=rene,slack:U2=vlada')!)).toEqual({
      'slack:U1': 'rene',
      'slack:U2': 'vlada',
    });
    expect(parseNaborApprovers('off')).toBeNull();
    expect(() => parseNaborApprovers('U1=rene')).toThrow();
    expect(() => parseNaborApprovers('slack:U1')).toThrow();
  });
});

describe('holdProposal', () => {
  it('refuses when the agent has no approvers', async () => {
    expect(await propose()).toEqual({ ok: false, reason: 'disabled' });
  });
  it('refuses a non-profile link, a missing reason, an empty or overlong text', async () => {
    await enable();
    expect((await propose({ profile: 'https://evil.example/in/x/' })).ok).toBe(false);
    expect((await propose({ reason: '' })).ok).toBe(false);
    expect((await propose({ text: '   ' })).ok).toBe(false);
    expect((await propose({ text: 'x'.repeat(1901) })).ok).toBe(false);
  });
  it('refuses a second open card for the same person', async () => {
    await enable();
    expect((await propose()).ok).toBe(true);
    expect(await propose({ text: 'jiný text' })).toEqual({ ok: false, reason: 'duplicate' });
  });
});

describe('approval → queue', () => {
  it('a click by someone who is not an approver queues nothing', async () => {
    await enable();
    const approvalId = await proposeViaModule();
    const card = await getPendingApproval(approvalId);
    expect(card?.approver_user_id).toBe(`${RENE},${VLADA}`);
    expect(JSON.parse(card!.options_json).map((o: { value: string }) => o.value)).toEqual(['approve', 'reject']);
    await click(approvalId, 'UMARTA');
    expect(queued()).toEqual([]);
    expect(await getPendingApproval(approvalId)).toBeDefined();
  });
  it('Vlada approves: the held text is queued verbatim, attributed to vlada, exactly once', async () => {
    await enable();
    const approvalId = await proposeViaModule();
    await click(approvalId, 'UVLADA');
    const q = queued();
    expect(q).toHaveLength(1);
    expect(q[0].text).toBe(TEXT);
    expect(q[0].approved_by).toBe('vlada');
    expect(q[0].profile).toBe(PROFILE);
    await click(approvalId, 'URENE'); // the card is resolved; a second click does nothing
    expect(queued()).toHaveLength(1);
  });
  it('Rene rejects: nothing is queued and the proposal is closed', async () => {
    await enable();
    const approvalId = await proposeViaModule();
    await click(approvalId, 'URENE', 'reject');
    expect(queued()).toEqual([]);
    expect((await getDb().get<{ status: string }>(`SELECT status FROM nabor_sends`))?.status).toBe('rejected');
  });
  it('an approver removed after the card was posted cannot release it', async () => {
    await enable();
    const approvalId = await proposeViaModule();
    await updateContainerConfigScalars('ag-1', { nabor_approvers: parseNaborApprovers(`${RENE}=rene`) });
    await click(approvalId, 'UVLADA');
    expect(queued()).toEqual([]);
    expect((await getDb().get<{ status: string }>(`SELECT status FROM nabor_sends`))?.status).toBe('failed');
    expect((await propose()).ok).toBe(true); // the person can be proposed again
  });
});
