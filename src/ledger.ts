/**
 * Job ledger (Wroughtworks decisions 0039–0041).
 *
 * The host — never the model — appends one row per step of a job. A job is one waking inbound
 * message handled by one agent's session. Rows follow the fleet event contract v1
 * (wroughtworks apps/mission-control/contract/events.v1.schema.json); `session_id` is the only
 * column outside the contract and is never exported.
 *
 *   - Separate SQLite file, data/ledger.db, insert-only: triggers refuse UPDATE and DELETE.
 *     The only way to remove rows is the retention and erasure procedure, which drops the
 *     trigger deliberately (0040, 0041).
 *   - Labels, never content (0041): labels are fixed host strings chosen here, never message text.
 *   - Off unless NANOCLAW_LEDGER names the environment (staging | production). Off, every
 *     function is a no-op and no file is created.
 *   - Never throws into the host: a ledger failure is logged and the work goes on.
 *   - Idempotent where the host repeats itself: a job starts once, ends once (unique indexes +
 *     INSERT OR IGNORE), so the sweep re-reading acks cannot double-count.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { readEnvFile } from './env.js';
import { log } from './log.js';

export type LedgerType =
  | 'handover'
  | 'started'
  | 'waiting'
  | 'approved'
  | 'rejected'
  | 'delivered'
  | 'failed'
  | 'blocked'
  | 'subagent_started'
  | 'subagent_finished'
  | 'feedback'
  | 'feedback_removed'
  | 'tool_used';
export type LedgerDirection = 'read' | 'write';
export type LedgerFeedback = 'positive' | 'negative' | 'other';
export type LedgerKind = 'conversation' | 'record' | 'message' | 'document';
export type LedgerGuard = 'harness' | 'proxy' | 'reply-routing' | 'approval-hold' | 'rights' | 'other';
export interface LedgerTokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface LedgerRow {
  seq: number;
  t: string;
  env: string;
  agent: string;
  job_id: string;
  request_id: string;
  type: LedgerType;
  kind: LedgerKind;
  tool: string;
  label: string;
  requester: string | null;
  from_agent: string | null;
  subagent_id: string | null;
  guard: LedgerGuard | null;
  tokens: string | null;
  feedback: LedgerFeedback | null;
  direction: LedgerDirection | null;
  session_id: string | null;
}

const ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const ENVS = new Set(['staging', 'production']);

let db: Database.Database | null = null;
let envName: string | null = null;
let resolved = false;

function configuredEnv(): string | null {
  const raw = process.env.NANOCLAW_LEDGER ?? readEnvFile(['NANOCLAW_LEDGER']).NANOCLAW_LEDGER ?? '';
  const v = raw.trim();
  if (!v) return null;
  if (!ENVS.has(v)) {
    log.warn('NANOCLAW_LEDGER must be staging or production; ledger stays off', { value: v });
    return null;
  }
  return v;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  t           TEXT NOT NULL,
  env         TEXT NOT NULL,
  agent       TEXT NOT NULL,
  job_id      TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  type        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  tool        TEXT NOT NULL,
  label       TEXT NOT NULL,
  requester   TEXT,
  from_agent  TEXT,
  subagent_id TEXT,
  guard       TEXT,
  tokens      TEXT,
  feedback    TEXT,
  direction   TEXT,
  session_id  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS events_once ON events(job_id, type)
  WHERE type IN ('handover', 'started', 'delivered', 'failed');
CREATE UNIQUE INDEX IF NOT EXISTS events_sub_once ON events(job_id, type, subagent_id)
  WHERE type IN ('subagent_started', 'subagent_finished');
CREATE INDEX IF NOT EXISTS events_job ON events(job_id, seq);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq);
CREATE INDEX IF NOT EXISTS events_t ON events(t);
-- Acked jobs waiting to be closed by the fallback once the session's container has stopped
-- (BUILD_LOG #1164). Bookkeeping, not part of the event record: rows are deleted when settled.
CREATE TABLE IF NOT EXISTS pending_end (
  job_id      TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_end_session ON pending_end(session_id);
-- Which job produced each message the agent delivered, so a reaction on it can be tied back to
-- the job (BUILD_LOG #1190). Bookkeeping, not part of the event record. Slack ts is unique per
-- channel, hence the key.
CREATE TABLE IF NOT EXISTS delivered_messages (
  platform  TEXT NOT NULL,
  channel   TEXT NOT NULL,
  ts        TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  agent     TEXT NOT NULL,
  instance  TEXT,
  t         TEXT NOT NULL,
  PRIMARY KEY (platform, channel, ts)
);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'ledger is append-only: use the retention procedure'); END;
`;

/** Columns added after the first release. Idempotent: checks the table before altering it. */
export function migrate(d: Database.Database): void {
  const cols = d.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'feedback')) d.exec('ALTER TABLE events ADD COLUMN feedback TEXT');
  if (!cols.some((c) => c.name === 'direction')) d.exec('ALTER TABLE events ADD COLUMN direction TEXT');
}

function handle(): Database.Database | null {
  if (resolved) return db;
  resolved = true;
  envName = configuredEnv();
  if (!envName) return null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    db = new Database(path.join(DATA_DIR, 'ledger.db'));
    db.pragma('journal_mode = WAL');
    db.exec(SCHEMA);
    migrate(db);
    log.info('Job ledger on', { env: envName });
  } catch (err) {
    log.error('Job ledger could not open; staying off', { err });
    db = null;
  }
  return db;
}

/** Tests only: open an in-memory ledger (or close it with null). */
export function _openLedgerForTest(env: string | null): Database.Database | null {
  db?.close();
  db = null;
  resolved = true;
  envName = env;
  if (env) {
    db = new Database(':memory:');
    db.exec(SCHEMA);
    migrate(db);
  }
  return db;
}

/** Tests only: the open ledger handle. */
export function _ledgerDbForTest(): Database.Database | null {
  return db;
}

export function ledgerOn(): boolean {
  return handle() !== null;
}

/** Contract ids allow [A-Za-z0-9_.:-]{1,80}; anything else is replaced by a stable digest. */
export function safeId(raw: string): string {
  if (ID.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9_.:-]/g, '_');
  if (cleaned.length <= 80) return cleaned || 'id';
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (Math.imul(31, h) + raw.charCodeAt(i)) | 0;
  return `${cleaned.slice(0, 68)}.${(h >>> 0).toString(36)}`;
}

/** Agent slug from the agent group's name: "Klára" → "klara". */
export function agentSlug(name: string): string {
  const s = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return /^[a-z]/.test(s) ? s : `a-${s}`.slice(0, 40);
}

function label(s: string): string {
  const one = s.replace(/[\r\n\t]+/g, ' ').trim();
  return (one.length > 80 ? one.slice(0, 79) + '…' : one) || 'Job';
}

function now(): string {
  return new Date().toISOString();
}

function run(fn: (d: Database.Database) => void, what: string): void {
  const d = handle();
  if (!d) return;
  try {
    fn(d);
  } catch (err) {
    log.warn('Job ledger write failed', { what, err });
  }
}

const INSERT = `INSERT OR IGNORE INTO events
  (t, env, agent, job_id, request_id, type, kind, tool, label, requester, from_agent, subagent_id, guard, tokens, feedback, direction, session_id)
  VALUES (@t, @env, @agent, @job_id, @request_id, @type, @kind, @tool, @label, @requester, @from_agent, @subagent_id, @guard, @tokens, @feedback, @direction, @session_id)`;

export interface JobStart {
  agentName: string;
  jobId: string;
  sessionId: string;
  /** Defaults to the job id: a request that starts here. */
  requestId?: string;
  kind?: LedgerKind;
  tool: string;
  label: string;
  requester?: string | null;
  /** Set when another agent handed this work over. */
  fromAgentName?: string;
}

/** A job begins: one waking message written to a session. Emits handover first when handed over. */
export function ledgerStart(s: JobStart): void {
  run((d) => {
    const base = {
      t: now(),
      env: envName,
      agent: agentSlug(s.agentName),
      job_id: safeId(s.jobId),
      request_id: safeId(s.requestId ?? s.jobId),
      kind: s.kind ?? 'conversation',
      tool: s.tool.slice(0, 40) || 'Slack',
      label: label(s.label),
      requester: s.requester ? safeId(s.requester) : null,
      from_agent: null as string | null,
      subagent_id: null,
      guard: null,
      tokens: null,
      feedback: null,
      direction: null,
      session_id: s.sessionId,
    };
    const ins = d.prepare(INSERT);
    d.transaction(() => {
      if (s.fromAgentName) ins.run({ ...base, type: 'handover', from_agent: agentSlug(s.fromAgentName) });
      ins.run({ ...base, type: 'started' });
    })();
  }, 'start');
}

function startedRow(d: Database.Database, jobId: string): LedgerRow | undefined {
  return d.prepare("SELECT * FROM events WHERE job_id = ? AND type = 'started'").get(safeId(jobId)) as
    | LedgerRow
    | undefined;
}

function ended(d: Database.Database, jobId: string): boolean {
  return !!d.prepare("SELECT 1 FROM events WHERE job_id = ? AND type IN ('delivered','failed')").get(jobId);
}

/** Append a follow-on event to a started job, copying the job's identity. No-op for unknown or ended jobs. */
function follow(
  d: Database.Database,
  jobId: string,
  type: LedgerType,
  extra: Partial<Pick<LedgerRow, 'label' | 'subagent_id' | 'guard' | 'tokens' | 'direction'>> & { tool?: string } = {},
): boolean {
  const j = startedRow(d, jobId);
  if (!j || ended(d, j.job_id)) return false;
  const r = d.prepare(INSERT).run({
    ...j,
    t: now(),
    type,
    from_agent: null,
    subagent_id: extra.subagent_id ?? null,
    guard: extra.guard ?? null,
    tokens: extra.tokens ?? null,
    feedback: null,
    direction: extra.direction ?? null,
    tool: extra.tool ?? j.tool,
    label: extra.label ? label(extra.label) : j.label,
  });
  return r.changes > 0;
}

function waitingNow(d: Database.Database, jobId: string): boolean {
  const last = d
    .prepare(
      "SELECT type FROM events WHERE job_id = ? AND type IN ('waiting','approved','rejected') ORDER BY seq DESC LIMIT 1",
    )
    .get(jobId) as { type: string } | undefined;
  return last?.type === 'waiting';
}

function openSubagents(d: Database.Database, jobId: string): string[] {
  return (
    d
      .prepare(
        `SELECT subagent_id FROM events WHERE job_id = ? AND type = 'subagent_started'
         AND subagent_id NOT IN (SELECT subagent_id FROM events WHERE job_id = ? AND type = 'subagent_finished')`,
      )
      .all(jobId, jobId) as Array<{ subagent_id: string }>
  ).map((r) => r.subagent_id);
}

/**
 * The job a session is working on now: its most recent started job that has not ended.
 * Used where the host knows the session but not the message (approvals, guards, handovers).
 */
export function currentJobId(sessionId: string): string | null {
  const d = handle();
  if (!d) return null;
  try {
    const r = d
      .prepare(
        `SELECT job_id FROM events e WHERE session_id = ? AND type = 'started'
         AND NOT EXISTS (SELECT 1 FROM events x WHERE x.job_id = e.job_id AND x.type IN ('delivered','failed'))
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { job_id: string } | undefined;
    return r?.job_id ?? null;
  } catch (err) {
    log.warn('Job ledger read failed', { what: 'currentJobId', err });
    return null;
  }
}

/** The request a job belongs to, for handing it on. */
export function requestIdOf(jobId: string): string | null {
  const d = handle();
  if (!d) return null;
  try {
    return startedRow(d, jobId)?.request_id ?? null;
  } catch {
    return null;
  }
}

/**
 * A job ends. Closes anything the contract requires closed first: open subagents finish, and a
 * job still waiting on a person is answered `rejected` before `failed` (it can never be delivered
 * while waiting). Idempotent: the first end wins.
 */
export function ledgerEnd(jobId: string, outcome: 'delivered' | 'failed', tokens?: LedgerTokens | null): void {
  run((d) => {
    const id = safeId(jobId);
    d.transaction(() => {
      if (!startedRow(d, id) || ended(d, id)) return;
      for (const sub of openSubagents(d, id)) follow(d, id, 'subagent_finished', { subagent_id: sub });
      let result = outcome;
      if (waitingNow(d, id)) {
        follow(d, id, 'rejected', { label: 'Ended while waiting on a person' });
        result = 'failed';
      }
      follow(d, id, result, { tokens: tokens ? JSON.stringify(cleanTokens(tokens)) : null });
    })();
  }, 'end');
}

/**
 * The host saw the container's ack for a job. The ack is not the end of the job's turn: a message
 * pushed into an open query is acked when it is pushed, before the turn that answers it. So the ack
 * is only noted here, and ledgerSettle closes it once the container has stopped — by then the
 * container's ledger_turn row, which carries the tokens, has been written.
 */
export function ledgerAcked(jobId: string, sessionId: string, outcome: 'delivered' | 'failed'): void {
  run((d) => {
    // The sweep hands over every terminal ack in the session's history on each pass; only a job
    // that started and is still open needs noting, so history stays a read.
    const id = safeId(jobId);
    if (!startedRow(d, id) || ended(d, id)) return;
    d.prepare('INSERT OR IGNORE INTO pending_end (job_id, session_id, outcome, at) VALUES (?, ?, ?, ?)').run(
      jobId,
      sessionId,
      outcome,
      new Date().toISOString(),
    );
  }, 'acked');
}

/**
 * Close a stopped session's acked jobs that no turn row ended. Jobs named by a turn row still
 * waiting for delivery are left for that row (it carries the tokens) and settled on a later sweep.
 */
export function ledgerSettle(sessionId: string, awaitingTurnRow: ReadonlySet<string> = new Set()): void {
  const d = handle();
  if (!d) return;
  let rows: { job_id: string; outcome: string }[] = [];
  try {
    rows = d.prepare('SELECT job_id, outcome FROM pending_end WHERE session_id = ?').all(sessionId) as typeof rows;
  } catch (err) {
    log.warn('Job ledger write failed', { what: 'settle', err });
    return;
  }
  for (const r of rows) {
    if (awaitingTurnRow.has(r.job_id)) continue;
    ledgerEnd(r.job_id, r.outcome === 'failed' ? 'failed' : 'delivered');
    run((db) => {
      db.prepare('DELETE FROM pending_end WHERE job_id = ?').run(r.job_id);
    }, 'settle');
  }
}

function cleanTokens(t: LedgerTokens): LedgerTokens {
  const n = (v: unknown) => (Number.isFinite(v) && (v as number) >= 0 ? Math.round(v as number) : 0);
  return { input: n(t.input), output: n(t.output), cache_read: n(t.cache_read), cache_write: n(t.cache_write) };
}

/** A held action goes to a person. Only the first concurrent hold opens a wait. */
export function ledgerWaiting(sessionId: string): void {
  run((d) => {
    const id = currentJobId(sessionId);
    if (id && !waitingNow(d, id)) follow(d, id, 'waiting');
  }, 'waiting');
}

/** A person answers a hold. */
export function ledgerAnswered(sessionId: string, outcome: 'approve' | 'reject'): void {
  run((d) => {
    const id = currentJobId(sessionId);
    if (id && waitingNow(d, id)) follow(d, id, outcome === 'approve' ? 'approved' : 'rejected');
  }, 'answered');
}

export function ledgerSubagent(jobId: string, phase: 'started' | 'finished', subagentId: string): void {
  run((d) => {
    const id = safeId(jobId);
    const sub = safeId(subagentId);
    if (phase === 'finished' && !openSubagents(d, id).includes(sub)) return;
    if (phase === 'started' && waitingNow(d, id)) return;
    follow(d, id, phase === 'started' ? 'subagent_started' : 'subagent_finished', { subagent_id: sub });
  }, 'subagent');
}

/**
 * A guard refused something. Attributed to the job named (when the host knows which message the
 * refused action answered), else to the session's current job. Unattributable refusals are
 * logged, not invented into a job.
 */
export function ledgerBlocked(sessionId: string, guard: LedgerGuard, what: string, jobId?: string | null): void {
  run((d) => {
    const named = jobId ? safeId(jobId) : null;
    const id = named && startedRow(d, named) ? named : currentJobId(sessionId);
    if (id) follow(d, id, 'blocked', { guard, label: what });
    else log.info('Guard refusal outside any recorded job', { sessionId, guard, what });
  }, 'blocked');
}

// ---- tool_used: an agent called an outside system (decision 0041: labels only) ----

/** Known vendors by lowercase substring of the MCP server name → display name. Order matters. */
const VENDORS: Array<[string, string]> = [
  ['notion', 'Notion'],
  ['raynet', 'RAYNET'],
  ['linkedin', 'LinkedIn'],
  ['gmail', 'Gmail'],
  ['drive', 'Google Drive'],
  ['calendar', 'Google Calendar'],
  ['slack', 'Slack'],
];

/** Display name of the outside system behind an MCP server name; tenant-neutral. */
export function toolDisplayName(server: string): string {
  const low = server.toLowerCase();
  for (const [needle, name] of VENDORS) if (low.includes(needle)) return name;
  const words = low.split(/[^a-z0-9]+/).filter(Boolean);
  const title = words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  return (title || 'Tool').slice(0, 40);
}

const WRITE_WORDS = new Set([
  'create',
  'update',
  'delete',
  'insert',
  'append',
  'post',
  'send',
  'write',
  'patch',
  'move',
  'archive',
  'add',
  'set',
  'upload',
  'comment',
]);

/** Write when any word part of the function name is a write verb (also plurals/-s forms: "updates"). */
export function toolDirection(fn: string): LedgerDirection {
  const words = fn
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => WRITE_WORDS.has(w)) ? 'write' : 'read';
}

/** Split `mcp__<server>__<fn>`; null for anything else (built-ins, malformed). */
export function parseMcpTool(name: string): { server: string; fn: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1], fn: m[2] } : null;
}

/** The agent's own delivery channel (reply/send tools); delivery is already the `delivered` event. */
const OWN_SERVERS = new Set(['nanoclaw']);

export const TOOL_USED_COALESCE_MS = 10_000;

/**
 * The agent's outside tool call succeeded. Records system + direction only: never the arguments,
 * result or any content. At most one event per (job, tool, direction) per 10 s. No-op outside a
 * started, unended job.
 */
export function ledgerToolUsed(sessionId: string, mcpToolName: string, jobId?: string | null): void {
  const p = parseMcpTool(String(mcpToolName ?? ''));
  if (!p || OWN_SERVERS.has(p.server.toLowerCase())) return;
  run((d) => {
    const id = jobId ? safeId(jobId) : currentJobId(sessionId);
    if (!id) return;
    const tool = toolDisplayName(p.server);
    const direction = toolDirection(p.fn);
    const since = new Date(Date.now() - TOOL_USED_COALESCE_MS).toISOString();
    const dup = d
      .prepare(
        "SELECT 1 FROM events WHERE job_id = ? AND type = 'tool_used' AND tool = ? AND direction = ? AND t > ? LIMIT 1",
      )
      .get(id, tool, direction, since);
    if (dup) return;
    follow(d, id, 'tool_used', { tool, direction, label: `${tool} ${direction}` });
  }, 'tool_used');
}

const POSITIVE = new Set(['+1', 'thumbsup', 'heart', 'white_check_mark', 'tada', 'raised_hands', 'clap']);
const NEGATIVE = new Set(['-1', 'thumbsdown', 'x', 'no_entry', 'disappointed']);

/** Slack's raw emoji name without colons or a skin-tone suffix: "+1::skin-tone-3" → "+1". */
export function cleanEmoji(raw: string): string {
  return raw
    .trim()
    .replace(/^:+|:+$/g, '')
    .replace(/::skin-tone-[2-6]$/, '');
}

export function classifyReaction(raw: string): LedgerFeedback {
  const e = cleanEmoji(raw);
  return POSITIVE.has(e) ? 'positive' : NEGATIVE.has(e) ? 'negative' : 'other';
}

export interface DeliveredMessage {
  platform: string;
  channel: string;
  /** Platform message id (Slack ts). */
  ts: string;
  jobId: string;
  /** Delivering adapter instance, when known: a sibling app in the channel must not double-count. */
  instance?: string | null;
}

/** The agent delivered a message for a job: remember which, so a later reaction can be tied back. */
export function ledgerDelivered(m: DeliveredMessage): void {
  run((d) => {
    // File-only uploads come back as `file-<ms>`, which is not a message a person can react to.
    if (!m.ts || m.ts.startsWith('file-')) return;
    const j = startedRow(d, m.jobId);
    if (!j) return;
    d.prepare(
      'INSERT OR IGNORE INTO delivered_messages (platform, channel, ts, job_id, agent, instance, t) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(m.platform, m.channel, m.ts, j.job_id, j.agent, m.instance ?? null, now());
  }, 'delivered-message');
}

export interface ReactionFeedback {
  platform: string;
  channel: string;
  ts: string;
  added: boolean;
  rawEmoji: string;
  /** The reacting person, already in the ledger's requester style ("slack:U0ABC"). */
  requester: string;
  /** Receiving adapter instance. */
  instance?: string | null;
}

/**
 * A person reacted to a message the agent delivered. Writes feedback / feedback_removed on the
 * job that produced it. Deliberately not `follow()`: feedback arrives after the job's end, when
 * follow() refuses. Nothing is written for a message we did not record delivering.
 */
export function ledgerFeedback(f: ReactionFeedback): void {
  run((d) => {
    const m = d
      .prepare('SELECT job_id, instance FROM delivered_messages WHERE platform = ? AND channel = ? AND ts = ?')
      .get(f.platform, f.channel, f.ts) as { job_id: string; instance: string | null } | undefined;
    if (!m) return;
    if (m.instance && f.instance && m.instance !== f.instance) return;
    const j = startedRow(d, m.job_id);
    if (!j) return;
    const emoji = cleanEmoji(f.rawEmoji);
    if (!emoji) return;
    d.prepare(INSERT).run({
      ...j,
      t: now(),
      type: f.added ? 'feedback' : 'feedback_removed',
      label: label(`Reaction :${emoji}:`),
      requester: safeId(f.requester),
      from_agent: null,
      subagent_id: null,
      guard: null,
      tokens: null,
      feedback: classifyReaction(emoji),
    });
  }, 'feedback');
}

/** Export rows as contract events (no session_id). */
export function toContractEvent(r: LedgerRow): Record<string, unknown> {
  const e: Record<string, unknown> = {
    v: 1,
    t: r.t,
    env: r.env,
    agent: r.agent,
    job_id: r.job_id,
    request_id: r.request_id,
    type: r.type,
    kind: r.kind,
    tool: r.tool,
    label: r.label,
  };
  if (r.requester) e.requester = r.requester;
  if (r.from_agent) e.from_agent = r.from_agent;
  if (r.subagent_id) e.subagent_id = r.subagent_id;
  if (r.guard) e.guard = r.guard;
  if (r.tokens) e.tokens = JSON.parse(r.tokens);
  if (r.feedback) e.feedback = r.feedback;
  if (r.direction) e.direction = r.direction;
  return e;
}
