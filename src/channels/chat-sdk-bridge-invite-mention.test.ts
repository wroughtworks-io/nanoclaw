/**
 * Mention-before-invite: a user tags the bot in a channel it is not in, Slack
 * offers to add it, and the join arrives with no message. On the bot's own
 * join the bridge reads back the channel and replays the inviter's tag
 * through the normal mention path (onInbound with isMention=true).
 *
 * Dispatch runs through the REAL Chat instance built in setup(), captured
 * via the mocked registerWebhookAdapter, as in the membership tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, Chat, Message } from 'chat';

import { createChatSdkBridge, findInviterMention, INVITE_MENTION_WINDOW_MS } from './chat-sdk-bridge.js';

vi.mock('../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
}));

import { registerWebhookAdapter } from '../webhook-server.js';

const BOT = 'U0BOT';
const INVITER = 'U0RENATA';
const CHANNEL = 'slack:C0ROOM:';

function msg(opts: { id: string; user: string; text: string; agoMs: number }): Message {
  const ts = `${Math.floor((Date.now() - opts.agoMs) / 1000)}.000100`;
  const plain = opts.text.replace(/<@(U[0-9A-Z]+)>/g, '@$1');
  return {
    id: ts,
    threadId: `slack:C0ROOM:${ts}`,
    text: plain,
    raw: { text: opts.text, user: opts.user, ts },
    author: { userId: opts.user, fullName: opts.user, userName: opts.user, isBot: false, isMe: false },
    metadata: { dateSent: new Date(Date.now() - opts.agoMs), edited: false },
    attachments: [],
    toJSON() {
      return { id: ts, text: plain, author: { userId: opts.user, fullName: opts.user } };
    },
  } as unknown as Message;
}

function slackStub(history: Message[]): Adapter & { fetchChannelMessages: ReturnType<typeof vi.fn> } {
  return {
    name: 'slack',
    botUserId: BOT,
    initialize: async () => {},
    channelIdFromThreadId: (t: string) => t.split(':').slice(0, 2).join(':'),
    fetchChannelMessages: vi.fn(async () => ({ messages: history })),
  } as unknown as Adapter & { fetchChannelMessages: ReturnType<typeof vi.fn> };
}

function lastRegisteredChat(): Chat {
  const calls = vi.mocked(registerWebhookAdapter).mock.calls;
  return calls[calls.length - 1][0] as Chat;
}

async function dispatch(fire: (options: { waitUntil: (p: Promise<unknown>) => void }) => void): Promise<void> {
  let task: Promise<unknown> | undefined;
  fire({
    waitUntil: (p) => {
      task = p;
    },
  });
  await task;
}

async function joinWith(history: Message[], userId = BOT, inviterId: string | undefined = INVITER) {
  const adapter = slackStub(history);
  const onInbound = vi.fn();
  const bridge = createChatSdkBridge({ adapter, instance: 'slack-klara', supportsThreads: true });
  await bridge.setup({ onInbound, onInboundEvent: () => {}, onMetadata: () => {}, onAction: () => {} });
  await dispatch((options) =>
    lastRegisteredChat().processMemberJoinedChannel({ adapter, channelId: CHANNEL, userId, inviterId }, options),
  );
  await bridge.teardown();
  return { onInbound, fetch: adapter.fetchChannelMessages };
}

beforeEach(async () => {
  const { initTestDb } = await import('../db/connection.js');
  const { runMigrations } = await import('../db/migrations/index.js');
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  const { closeDb } = await import('../db/connection.js');
  await closeDb();
  vi.restoreAllMocks();
});

describe('mention before invite', () => {
  it("replays the inviter's tag as the first mention when the bot is added", async () => {
    const tag = msg({ id: 'a', user: INVITER, text: `<@${BOT}> prosím vlož nový úkol`, agoMs: 60_000 });
    const { onInbound, fetch } = await joinWith([tag]);

    expect(fetch).toHaveBeenCalledWith(CHANNEL, expect.objectContaining({ direction: 'backward' }));
    expect(onInbound).toHaveBeenCalledTimes(1);
    const [channelId, threadId, inbound] = onInbound.mock.calls[0];
    expect(channelId).toBe('slack:C0ROOM');
    expect(threadId).toBe(tag.threadId);
    expect(inbound).toMatchObject({ id: tag.id, isMention: true, isGroup: true });
    expect(inbound.content.senderId).toBe(INVITER);
  });

  it('does nothing when the inviter did not tag the bot', async () => {
    const plain = msg({ id: 'a', user: INVITER, text: 'přidávám Kláru', agoMs: 30_000 });
    const { onInbound } = await joinWith([plain]);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it('ignores a tag older than the window', async () => {
    const old = msg({
      id: 'a',
      user: INVITER,
      text: `<@${BOT}> starý dotaz`,
      agoMs: INVITE_MENTION_WINDOW_MS + 60_000,
    });
    const { onInbound } = await joinWith([old]);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it('ignores a tag by someone other than the inviter', async () => {
    const other = msg({ id: 'a', user: 'U0SOMEONE', text: `<@${BOT}> cizí dotaz`, agoMs: 30_000 });
    const { onInbound } = await joinWith([other]);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it('does not read history when someone other than the bot joins', async () => {
    const tag = msg({ id: 'a', user: INVITER, text: `<@${BOT}> dotaz`, agoMs: 30_000 });
    const { onInbound, fetch } = await joinWith([tag], 'U0HUMAN');
    expect(fetch).not.toHaveBeenCalled();
    expect(onInbound).not.toHaveBeenCalled();
  });

  it('a failing history read is contained', async () => {
    const adapter = slackStub([]);
    adapter.fetchChannelMessages.mockRejectedValueOnce(new Error('missing_scope'));
    const onInbound = vi.fn();
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true });
    await bridge.setup({ onInbound, onInboundEvent: () => {}, onMetadata: () => {}, onAction: () => {} });
    await expect(
      dispatch((options) =>
        lastRegisteredChat().processMemberJoinedChannel(
          { adapter, channelId: CHANNEL, userId: BOT, inviterId: INVITER },
          options,
        ),
      ),
    ).resolves.toBeUndefined();
    expect(onInbound).not.toHaveBeenCalled();
    await bridge.teardown();
  });
});

describe('findInviterMention', () => {
  it('picks the newest qualifying tag', () => {
    const older = msg({ id: 'a', user: INVITER, text: `<@${BOT}> první`, agoMs: 120_000 });
    const newer = msg({ id: 'b', user: INVITER, text: `<@${BOT}> druhý`, agoMs: 10_000 });
    const hit = findInviterMention([older, newer], {
      botUserId: BOT,
      inviterId: INVITER,
      now: Date.now(),
      windowMs: INVITE_MENTION_WINDOW_MS,
    });
    expect(hit).toBe(newer);
  });
});
