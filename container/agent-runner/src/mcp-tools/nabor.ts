/**
 * Nábor MCP tool (decision 0034): navrhnout_osloveni.
 *
 * Fire-and-forget: the host holds the text, posts an approval card in this
 * conversation, and only a configured approver can release it. Nothing here
 * can send or queue a message. Registered when the agent's folder carries
 * NABOR.md (the template ships it); the host refuses anyway for any agent
 * without approvers configured.
 */
import fs from 'fs';

import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const err = (text: string) => ({ content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true });

export const navrhnoutOsloveni: McpToolDefinition = {
  tool: {
    name: 'navrhnout_osloveni',
    description:
      "Propose contacting ONE candidate on LinkedIn from Vláďa's account (write his name Vláďa, never Vlada). The host posts an approval card in this conversation with exactly your text; only Rene or Vlada can approve it, and only then is it queued for sending. Do not ask for approval yourself and do not say it was sent. Text in Czech unless the candidate is clearly not Czech-speaking.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        profile: { type: 'string', description: 'LinkedIn profile link, https://www.linkedin.com/in/…/' },
        name: { type: 'string', description: 'Full name as on LinkedIn' },
        headline: { type: 'string', description: 'Current title and company, as on LinkedIn' },
        reason: {
          type: 'string',
          description: 'Why this person matches the role brief, with the evidence (max 600 characters)',
        },
        text: { type: 'string', description: 'The exact message to send, as Vláďa (max 1900 characters)' },
      },
      required: ['profile', 'name', 'reason', 'text'],
    },
  },
  async handler(args) {
    for (const k of ['profile', 'name', 'reason', 'text'])
      if (typeof args[k] !== 'string' || !String(args[k]).trim()) return err(`${k} is required`);
    await writeMessageOut({
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'system',
      content: JSON.stringify({
        action: 'nabor_propose',
        profile: args.profile,
        name: args.name,
        headline: args.headline ?? null,
        reason: args.reason,
        text: args.text,
      }),
    });
    return ok('Proposal sent. The host is posting the approval card now; wait for René or Vláďa.');
  },
};

if (fs.existsSync('/workspace/agent/NABOR.md')) registerTools([navrhnoutOsloveni]);
