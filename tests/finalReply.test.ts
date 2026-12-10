import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'discord.js';
import { sessionManager, type ActiveSession } from '../src/sessions/sessionManager.js';
import { setupEventHandlers } from '../src/sessions/eventHandler.js';
import { setDefaultDisplayMode } from '../src/sessions/displayMode.js';

// Drives the real SDK-event → Discord handlers with a fake channel and session (no CLI is spawned)
const CH = 'final-reply-channel';
let sent: unknown[] = [];

const channel = {
  id: CH,
  isTextBased: () => true,
  sendTyping: vi.fn(async () => {}),
  send: vi.fn(async (m: unknown) => {
    sent.push(m);
    return { id: `m${sent.length}`, edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
  }),
  messages: {
    fetchPins: vi.fn(async () => ({ items: [] })),
    fetch: vi.fn(async () => ({ find: () => undefined })),
  },
};

const client = { channels: { cache: { get: (id: string) => (id === CH ? channel : undefined) } }, user: { id: 'bot' } };

const settle = () => new Promise((r) => setTimeout(r, 20));
const textOf = (m: unknown) => (typeof m === 'string' ? m : (m as { content?: string }).content);
const replies = () => sent.map(textOf).filter((t) => t === 'Hello there');

function stream(event: Record<string, unknown>) {
  sessionManager.emit('stream_event', CH, { type: 'stream_event', event });
}

/** One assistant message with text, streamed (stream events) and then delivered as a whole. */
async function finalMessage(opts: { switchToBeforeAssistant?: 'full' | 'focus' } = {}) {
  stream({ type: 'message_start', message: { id: 'msg_1' } });
  stream({ type: 'content_block_start', content_block: { type: 'text' } });
  stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello there' } });
  stream({ type: 'content_block_stop' });
  await settle();
  if (opts.switchToBeforeAssistant) setDefaultDisplayMode(opts.switchToBeforeAssistant);
  sessionManager.emit('assistant', CH, { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'Hello there' }] } });
  await settle();
}

async function result() {
  sessionManager.emit('result', CH, { type: 'result', subtype: 'success', result: 'Hello there', total_cost_usd: 0 });
  await settle();
}

describe('final reply across display mode switches', () => {
  beforeAll(() => {
    setupEventHandlers(client as unknown as Client);
    sessionManager.attachSession({
      channelId: CH,
      guildId: 'g',
      userId: '', // no "Done." mention, so no context-usage call on the fake query
      sessionId: 's',
      cwd: '/tmp',
      state: 'idle',
      permissionMode: 'default',
      profile: 'default',
      totalCostUsd: 0,
      createdAt: '',
    } as unknown as ActiveSession);
  });

  beforeEach(() => {
    sent = [];
  });

  it('focus: posts the reply once, at the end of the turn', async () => {
    setDefaultDisplayMode('focus');
    await finalMessage();
    expect(replies()).toHaveLength(0);
    await result();
    expect(replies()).toHaveLength(1);
  });

  it('full: posts the streamed reply once and not again at the end', async () => {
    setDefaultDisplayMode('full');
    await finalMessage();
    await result();
    expect(replies()).toHaveLength(1);
  });

  it('full → focus after the reply streamed: not posted twice', async () => {
    setDefaultDisplayMode('full');
    await finalMessage({ switchToBeforeAssistant: 'focus' });
    await result();
    expect(replies()).toHaveLength(1);
  });

  it('focus → full between the last message and the result: still posted', async () => {
    setDefaultDisplayMode('focus');
    await finalMessage();
    setDefaultDisplayMode('full');
    await result();
    expect(replies()).toHaveLength(1);
  });
});
