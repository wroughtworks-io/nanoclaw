/**
 * Nábor module (decision 0034) — the agent's `navrhnout_osloveni` system action
 * and the approval it raises. Logic and checks live in src/nabor.ts.
 *
 *   nabor_propose → hold the proposal, post an approval card in the
 *     conversation's channel that only the configured approvers can resolve.
 *   approve       → write the held text verbatim to the Mac worker's queue.
 *   reject        → mark it rejected (reason, if any, reaches the agent through
 *     the approvals module's own reason capture).
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/types.js';
import {
  approveSend,
  attachApproval,
  cardQuestion,
  holdProposal,
  markResolved,
  MAX_REASON_LEN,
  MAX_TEXT_LEN,
} from '../../nabor.js';
import { notifyAgent, registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { registerApprovalResolvedHandler } from '../approvals/primitive.js';

const ACTION = 'nabor_send';

const REFUSALS: Record<string, string> = {
  disabled: 'outreach is not enabled for this agent; nothing was proposed.',
  bad_profile: 'profile must be a LinkedIn profile link (https://www.linkedin.com/in/…/).',
  no_name: 'name is required.',
  no_reason: `reason is required (why this person matches, max ${MAX_REASON_LEN} characters).`,
  empty: 'the message text was empty.',
  too_long: `the message is longer than ${MAX_TEXT_LEN} characters; shorten it.`,
  duplicate: 'a card for this person is already waiting for approval; do not propose them again.',
};

registerDeliveryAction(
  'nabor_propose',
  async (content, session) => {
    const outcome = await holdProposal(session, content);
    if (!outcome.ok) {
      await notifyAgent(session, `navrhnout_osloveni refused: ${REFUSALS[outcome.reason]}`);
      return;
    }
    const { send, approvers } = outcome;
    const approvalId = await requestApproval({
      session,
      agentName: 'nabor',
      action: ACTION,
      payload: { sendId: send.id },
      title: `Oslovit: ${send.name}`,
      question: cardQuestion(send),
      approverUserIds: Object.keys(approvers),
      deliverToSessionChannel: true,
      options: [
        { label: 'Schválit a odeslat', selectedLabel: '✅ Schváleno k odeslání', value: 'approve', style: 'primary' },
        { label: 'Neposílat', selectedLabel: '❌ Neposílat', value: 'reject', style: 'danger' },
      ],
    });
    if (approvalId) await attachApproval(send.id, approvalId);
    else await markResolved(send.id, 'failed'); // requestApproval already told the agent why
  },
  unguarded(
    'holds a proposal and posts a card; nothing is sent until a configured approver clicks Approve, checked twice in host code',
  ),
);

registerApprovalHandler(ACTION, async ({ payload, userId, notify }) => {
  const sendId = String(payload.sendId ?? '');
  let by: string;
  try {
    ({ by } = await approveSend(sendId, userId));
  } catch (e) {
    await markResolved(sendId, 'failed'); // the card is spent; let the agent propose this person again
    throw e;
  }
  await notify(
    `Oslovení ${sendId} schválil(a) ${by}. Text je ve frontě pro odeslání z účtu Vládi; odešle ho worker na Macu.`,
  );
});

registerApprovalResolvedHandler(async ({ approval, outcome }) => {
  if (approval.action !== ACTION || outcome !== 'reject') return;
  const sendId = String((JSON.parse(approval.payload) as { sendId?: string }).sendId ?? '');
  if (sendId) await markResolved(sendId, 'rejected');
});
