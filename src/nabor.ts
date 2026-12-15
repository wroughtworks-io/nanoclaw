/**
 * Nábor — recruiting outreach from the owner's LinkedIn (Wroughtworks decision 0034).
 *
 * The agent proposes a contact; the host holds the exact text and posts an
 * approval card in the conversation's own channel. Only the users named in
 * container_configs.nabor_approvers may approve. On approval the host writes
 * the held text, verbatim, to data/nabor/<agent_group_id>/approved/<id>.json —
 * outside every container mount, so the agent can neither forge nor edit an
 * approved send. The worker on Rene's Mac pulls that directory over ssh.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { getContainerConfig } from './db/container-configs.js';
import { getDb } from './db/connection.js';
import type { Session } from './types.js';

export const MAX_TEXT_LEN = 1900; // LinkedIn message limit is higher; this keeps cards readable
export const MAX_REASON_LEN = 600;
const PROFILE_RE = /^https:\/\/www\.linkedin\.com\/in\/[^/?#\s]+\/?$/;

export interface NaborSend {
  id: string;
  agent_group_id: string;
  session_id: string;
  approval_id: string | null;
  profile: string;
  name: string;
  headline: string | null;
  reason: string;
  text: string;
  status: 'awaiting' | 'approved' | 'rejected' | 'failed';
  approved_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

export const queueDir = (agentGroupId: string): string => path.join(DATA_DIR, 'nabor', agentGroupId, 'approved');

/** Approvers for an agent: namespaced user id → short name. Empty = feature off. */
export async function approversOf(agentGroupId: string): Promise<Record<string, string>> {
  const raw = (await getContainerConfig(agentGroupId))?.nabor_approvers;
  if (!raw) return {};
  try {
    const map = JSON.parse(raw) as Record<string, string>;
    return map && typeof map === 'object' ? map : {};
    // eslint-disable-next-line no-catch-all/no-catch-all -- a malformed config means no approvers: the feature is off, never open
  } catch {
    return {};
  }
}

export type ProposeInput = { profile?: unknown; name?: unknown; headline?: unknown; reason?: unknown; text?: unknown };
export type ProposeOutcome =
  | { ok: true; send: NaborSend; approvers: Record<string, string> }
  | { ok: false; reason: 'disabled' | 'bad_profile' | 'no_name' | 'no_reason' | 'empty' | 'too_long' | 'duplicate' };

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Validate and hold a proposal. The caller posts the card and records its approval id. */
export async function holdProposal(session: Session, input: ProposeInput): Promise<ProposeOutcome> {
  const approvers = await approversOf(session.agent_group_id);
  if (Object.keys(approvers).length === 0) return { ok: false, reason: 'disabled' };
  const profile = str(input.profile).replace(/\/?$/, '/');
  if (!PROFILE_RE.test(profile)) return { ok: false, reason: 'bad_profile' };
  const name = str(input.name);
  if (!name) return { ok: false, reason: 'no_name' };
  const reason = str(input.reason);
  if (!reason || reason.length > MAX_REASON_LEN) return { ok: false, reason: 'no_reason' };
  const text = typeof input.text === 'string' ? input.text.replace(/\r\n/g, '\n').trim() : '';
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > MAX_TEXT_LEN) return { ok: false, reason: 'too_long' };
  // One open card per person at a time; earlier contacts are the worker's ledger's business (it calls them out).
  const open = await getDb().get<{ id: string }>(
    `SELECT id FROM nabor_sends WHERE agent_group_id = ? AND profile = ? AND status = 'awaiting'`,
    session.agent_group_id,
    profile,
  );
  if (open) return { ok: false, reason: 'duplicate' };
  const send: NaborSend = {
    id: `nab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    agent_group_id: session.agent_group_id,
    session_id: session.id,
    approval_id: null,
    profile,
    name,
    headline: str(input.headline) || null,
    reason,
    text,
    status: 'awaiting',
    approved_by: null,
    created_at: new Date().toISOString(),
    resolved_at: null,
  };
  await getDb().run(
    `INSERT INTO nabor_sends (id, agent_group_id, session_id, approval_id, profile, name, headline, reason, text, status, created_at)
     VALUES (@id, @agent_group_id, @session_id, NULL, @profile, @name, @headline, @reason, @text, 'awaiting', @created_at)`,
    { ...send },
  );
  return { ok: true, send, approvers };
}

export async function attachApproval(sendId: string, approvalId: string): Promise<void> {
  await getDb().run(`UPDATE nabor_sends SET approval_id = ? WHERE id = ?`, approvalId, sendId);
}

export async function getSend(id: string): Promise<NaborSend | undefined> {
  return getDb().get<NaborSend>(`SELECT * FROM nabor_sends WHERE id = ?`, id);
}

/** Czech card body. The text is shown exactly as it will be sent. */
export function cardQuestion(s: Pick<NaborSend, 'name' | 'headline' | 'profile' | 'reason' | 'text'>): string {
  const quoted = s.text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  return [
    `*${s.name}*${s.headline ? ` — ${s.headline}` : ''}`,
    s.profile,
    '',
    `*Proč:* ${s.reason}`,
    '',
    '*Zpráva (odešle se přesně takto, z účtu Vlady):*',
    quoted,
  ].join('\n');
}

/**
 * The approved click. Re-checks the clicker against the agent's approvers (the
 * card's own approver list is the first gate; this is the second), then writes
 * the held text verbatim to the queue. Returns the approver's short name.
 */
export async function approveSend(sendId: string, clickerId: string): Promise<{ by: string; file: string }> {
  const s = await getSend(sendId);
  if (!s) throw new Error(`no such proposal ${sendId}`);
  if (s.status !== 'awaiting') throw new Error(`proposal ${sendId} is already ${s.status}`);
  const by = (await approversOf(s.agent_group_id))[clickerId];
  if (!by) throw new Error(`${clickerId} is not an approver for this agent`);
  const dir = queueDir(s.agent_group_id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${s.id}.json`);
  const approvedAt = new Date().toISOString();
  const body = JSON.stringify(
    {
      id: s.id,
      profile: s.profile,
      name: s.name,
      headline: s.headline,
      reason: s.reason,
      text: s.text,
      approved_by: by,
      approved_at: approvedAt,
    },
    null,
    2,
  );
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file); // the worker never sees a half-written file
  await getDb().run(
    `UPDATE nabor_sends SET status = 'approved', approved_by = ?, resolved_at = ? WHERE id = ?`,
    by,
    approvedAt,
    s.id,
  );
  return { by, file };
}

export async function markResolved(sendId: string, status: 'rejected' | 'failed'): Promise<void> {
  await getDb().run(
    `UPDATE nabor_sends SET status = ?, resolved_at = ? WHERE id = ? AND status = 'awaiting'`,
    status,
    new Date().toISOString(),
    sendId,
  );
}
