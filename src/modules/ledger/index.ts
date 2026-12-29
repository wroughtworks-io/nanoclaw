/**
 * Job ledger module (Wroughtworks decisions 0039–0041): what only the container sees, and the
 * owner's answers to held actions. The core hooks (job start, acks, retries, approval created,
 * handover) live at their call sites and call src/ledger.ts directly.
 *
 *   ledger_turn      → the turn's batch ended; first job carries the SDK's token usage.
 *   ledger_subagent  → a subagent (SDK Task) started or finished inside a job.
 *   ledger_blocked   → the container's harness refused a tool call (tool name only).
 *   ledger_tool_used → an outside (MCP) tool call succeeded (tool name only; host derives system,
 *                      direction, coalescing).
 *
 * Unguarded: both only append bookkeeping to the ledger. They store no content and change
 * nothing the agent or a person can see. Off when the ledger is off.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/types.js';
import {
  ledgerAnswered,
  ledgerBlocked,
  ledgerEnd,
  ledgerSubagent,
  ledgerToolUsed,
  type LedgerTokens,
} from '../../ledger.js';
import { registerApprovalResolvedHandler } from '../approvals/primitive.js';

function tokensFrom(u: unknown): LedgerTokens | null {
  if (!u || typeof u !== 'object') return null;
  const o = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  return {
    input: n(o.input_tokens),
    output: n(o.output_tokens),
    cache_read: n(o.cache_read_input_tokens),
    cache_write: n(o.cache_creation_input_tokens),
  };
}

registerDeliveryAction(
  'ledger_turn',
  async (content) => {
    const ids = Array.isArray(content.job_ids) ? content.job_ids.filter((x): x is string => typeof x === 'string') : [];
    const outcome = content.is_error === true ? 'failed' : 'delivered';
    const tokens = tokensFrom(content.usage);
    ids.forEach((id, i) => ledgerEnd(id, outcome, i === 0 ? tokens : null));
  },
  unguarded('appends turn bookkeeping (outcome, token counts) to the host ledger; no content, no side effect'),
);

registerDeliveryAction(
  'ledger_subagent',
  async (content) => {
    if (typeof content.job_id !== 'string' || typeof content.subagent_id !== 'string') return;
    if (content.phase !== 'started' && content.phase !== 'finished') return;
    ledgerSubagent(content.job_id, content.phase, content.subagent_id);
  },
  unguarded('appends subagent bookkeeping to the host ledger; no content, no side effect'),
);

registerDeliveryAction(
  'ledger_blocked',
  async (content, session) => {
    const tool = typeof content.tool === 'string' ? content.tool.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) : '';
    if (!tool) return;
    ledgerBlocked(session.id, 'harness', `${tool} denied by the harness`);
  },
  unguarded('appends a harness refusal (tool name only) to the host ledger; no content, no side effect'),
);

registerDeliveryAction(
  'ledger_tool_used',
  async (content, session) => {
    if (typeof content.tool !== 'string') return;
    ledgerToolUsed(session.id, content.tool.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 200));
  },
  unguarded(
    'appends an outside-tool-call marker (system and read/write only) to the host ledger; no content, no side effect',
  ),
);

registerApprovalResolvedHandler(({ session, outcome }) => ledgerAnswered(session.id, outcome));
